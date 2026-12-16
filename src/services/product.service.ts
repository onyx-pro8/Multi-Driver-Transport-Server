import type { PoolClient } from "pg";
import { pool } from "../database";
import {
  DELIVERY_OPTIONS,
  DRIVER_PAYMENT_TYPES,
  PAYMENT_TYPES,
  SZP_PRODUCT_SUBTOPIC,
  type DeliveryOption,
  type PaymentType,
  type ProductCategory,
  type ProductStatus,
  type ProductUnit,
  type Temperature,
  type TimeSlot,
  normalizeOfferSlots,
  poundsPerUnit,
} from "../models/mdtms.model";
import { userHasRole } from "./participants.service";
import { PAYMENT_CURRENCY } from "../models/payments.model";
import { cardPaymentsOn, getPaymentSettings } from "./paymentSettings.service";
import { payoutActiveSql, payoutBlockedSql } from "./payoutAccount.service";
import { getSzpConfig } from "./szpAuth.service";

/**
 * Seller listings (Draft: Seller "Post Item").
 *
 * Status flow: draft → published ⇄ paused. A published listing whose stock
 * runs out becomes sold_out and goes back to published when stock returns.
 * A listing with orders is never hard-deleted: it is marked removed so the
 * orders keep their history.
 */

export const MAX_PRODUCT_IMAGES = 5;
export const MAX_IMAGE_BYTES = 1_500_000;
const IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);

export class ProductError extends Error {
  status: number;
  details?: unknown;
  constructor(message: string, status = 400, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export interface ProductInput {
  name?: string;
  description?: string;
  category?: ProductCategory;
  temperature?: Temperature;
  unit?: ProductUnit;
  price?: number | null;
  currency?: string;
  stock_qty?: number;
  min_qty?: number;
  harvest_date?: string | null;
  /** Older pages send one slot; it becomes the list. */
  harvest_slot?: TimeSlot;
  /** The slots the seller offers; the buyer picks one of them. */
  time_slots?: TimeSlot[];
  pickup_address?: string;
  pickup_lat?: number | null;
  pickup_lng?: number | null;
  delivery_options?: DeliveryOption[];
  payment_methods?: PaymentType[];
  /** Size of one unit, from listings made before the shipping box; their orders still use it. */
  unit_length_in?: number | null;
  unit_width_in?: number | null;
  unit_height_in?: number | null;
  /** Weight of one unit in lb. Not asked for lb and kg, which weigh what they say. */
  unit_weight_lbs?: number | null;
  /** The box the seller ships in, in inches, and how many of the unit one box holds. */
  box_length_in?: number | null;
  box_width_in?: number | null;
  box_height_in?: number | null;
  box_capacity?: number | null;
}

export interface ProductImage {
  id: number;
  position: number;
  url: string;
}

/** What a buyer can choose right now. */
export interface ProductOffer {
  delivery_options: DeliveryOption[];
  payment_methods: PaymentType[];
  /** The seller still has to register for payouts, so this is less than the listing says. */
  limited: boolean;
  /** "Online" means paying by card inside MDTMS. Otherwise seller and buyer arrange it themselves. */
  card: boolean;
}

/**
 * A seller who has not registered for payouts sells for pick-up with cash
 * only. The listing keeps its own choices; they come back by themselves once
 * the seller is registered. Both lists are empty when nothing is left to choose.
 */
export function productOffer(
  delivery: DeliveryOption[],
  payments: PaymentType[],
  sellerBlocked: boolean,
  sellerTakesCards = false
): ProductOffer {
  if (!sellerBlocked) {
    return { delivery_options: delivery, payment_methods: payments, limited: false, card: sellerTakesCards && payments.includes("online") };
  }
  const possible = delivery.includes("pickup") && payments.includes("cash");
  return {
    delivery_options: possible ? ["pickup"] : [],
    payment_methods: possible ? ["cash"] : [],
    limited: true,
    card: false,
  };
}

const NOTHING_TO_ORDER =
  "Buyers cannot order this item yet. Register for payouts (Payouts in the menu), or turn on Pick-up and Cash for it.";

export interface Product {
  id: number;
  seller_user_id: number;
  seller_name: string;
  seller_company: string;
  seller_on_szp: boolean;
  name: string;
  description: string;
  category: ProductCategory;
  temperature: Temperature;
  unit: ProductUnit;
  price: number | null;
  currency: string;
  stock_qty: number;
  min_qty: number;
  harvest_date: string | null;
  harvest_slot: TimeSlot;
  time_slots: TimeSlot[];
  pickup_address: string;
  pickup_lat: number | null;
  pickup_lng: number | null;
  delivery_options: DeliveryOption[];
  payment_methods: PaymentType[];
  /** What buyers can choose now; less than the two lists above while the seller is not registered for payouts. */
  offer: ProductOffer;
  unit_length_in: number | null;
  unit_width_in: number | null;
  unit_height_in: number | null;
  unit_weight_lbs: number | null;
  box_length_in: number | null;
  box_width_in: number | null;
  box_height_in: number | null;
  box_capacity: number | null;
  status: ProductStatus;
  published_at: string | null;
  last_broadcast_at: string | null;
  last_broadcast_count: number | null;
  last_broadcast_note: string | null;
  removed: boolean;
  images: ProductImage[];
  image_url: string | null;
  missing_fields: string[];
  order_count: number;
  created_at: string;
  updated_at: string;
}

/** What anyone with the link sees before signing in. */
export interface ProductPreview {
  id: number;
  name: string;
  description: string;
  category: ProductCategory;
  temperature: Temperature;
  unit: ProductUnit;
  price: number | null;
  currency: string;
  stock_qty: number;
  status: ProductStatus;
  seller_name: string;
  harvest_date: string | null;
  harvest_slot: TimeSlot;
  time_slots: TimeSlot[];
  images: ProductImage[];
  image_url: string | null;
  available: boolean;
}

export interface Viewer {
  userId: number;
  isAdmin: boolean;
}

const selectProducts = async () => `
  SELECT p.*, u.full_name AS seller_name, u.company_name AS seller_company,
         (u.szp_subject_id IS NOT NULL) AS seller_on_szp,
         (SELECT COUNT(*)::int FROM orders o WHERE o.product_id = p.id) AS order_count,
         ${await payoutBlockedSql("p.seller_user_id")} AS seller_blocked,
         ${(await cardPaymentsOn()) ? `(p.currency = '${PAYMENT_CURRENCY}' AND ${payoutActiveSql("p.seller_user_id")})` : "FALSE"} AS seller_takes_cards
  FROM products p
  JOIN users u ON u.id = p.seller_user_id`;

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function iso(value: unknown): string | null {
  return value ? new Date(String(value)).toISOString() : null;
}

function dateOnly(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, "0");
    const d = String(value.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(value).slice(0, 10);
}

function jsonList<T extends string>(value: unknown, allowed: readonly T[]): T[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? safeParse(value) : [];
  return (Array.isArray(list) ? list : []).filter((v): v is T => allowed.includes(v as T));
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return [];
  }
}

export function productImageUrl(productId: number, imageId: number): string {
  return `/api/products/${productId}/images/${imageId}`;
}

async function loadImages(productIds: number[]): Promise<Map<number, ProductImage[]>> {
  const map = new Map<number, ProductImage[]>();
  if (productIds.length === 0) return map;
  const result = await pool.query(
    `SELECT id, product_id, position FROM product_images
     WHERE product_id = ANY($1::int[]) ORDER BY product_id, position, id`,
    [productIds]
  );
  for (const row of result.rows) {
    const productId = Number(row.product_id);
    const list = map.get(productId) ?? [];
    list.push({ id: Number(row.id), position: Number(row.position), url: productImageUrl(productId, Number(row.id)) });
    map.set(productId, list);
  }
  return map;
}

/** Fields a listing needs before it can be published, by name. */
export function missingProductFields(p: {
  name: string;
  description: string;
  price: number | null;
  stock_qty: number;
  harvest_date: string | null;
  pickup_address: string;
  pickup_lat: number | null;
  pickup_lng: number | null;
  delivery_options: DeliveryOption[];
  payment_methods: PaymentType[];
  unit: ProductUnit;
  unit_weight_lbs: number | null;
  box_length_in: number | null;
  box_width_in: number | null;
  box_height_in: number | null;
  box_capacity: number | null;
  image_count: number;
}): string[] {
  const missing: string[] = [];
  if (!p.name.trim()) missing.push("name");
  if (!p.description.trim()) missing.push("description");
  if (p.price == null || p.price <= 0) missing.push("price");
  if (!p.harvest_date) missing.push("harvest_date");
  if (!p.pickup_address.trim() || p.pickup_lat == null || p.pickup_lng == null) missing.push("pickup_location");
  if (p.delivery_options.length === 0) missing.push("delivery_options");
  if (p.payment_methods.length === 0) missing.push("payment_methods");
  if (p.delivery_options.includes("mdtms")) {
    if (!p.box_length_in || !p.box_width_in || !p.box_height_in) missing.push("box_size");
    if (!p.box_capacity) missing.push("box_capacity");
    if (poundsPerUnit(p.unit, p.unit_weight_lbs) == null) missing.push("unit_weight_lbs");
  }
  if (p.image_count === 0) missing.push("images");
  return missing;
}

function rowToProduct(row: Record<string, unknown>, images: ProductImage[]): Product {
  const base = {
    id: Number(row.id),
    seller_user_id: Number(row.seller_user_id),
    seller_name: String(row.seller_name ?? ""),
    seller_company: String(row.seller_company ?? ""),
    seller_on_szp: Boolean(row.seller_on_szp),
    name: String(row.name ?? ""),
    description: String(row.description ?? ""),
    category: String(row.category) as ProductCategory,
    temperature: String(row.temperature) as Temperature,
    unit: String(row.unit) as ProductUnit,
    price: num(row.price),
    currency: String(row.currency ?? "USD"),
    stock_qty: num(row.stock_qty) ?? 0,
    min_qty: num(row.min_qty) ?? 1,
    harvest_date: dateOnly(row.harvest_date),
    harvest_slot: String(row.harvest_slot ?? "anytime") as TimeSlot,
    time_slots: normalizeOfferSlots(Array.isArray(row.time_slots) ? row.time_slots : [row.harvest_slot]),
    pickup_address: String(row.pickup_address ?? ""),
    pickup_lat: num(row.pickup_lat),
    pickup_lng: num(row.pickup_lng),
    delivery_options: jsonList(row.delivery_options, DELIVERY_OPTIONS),
    payment_methods: jsonList(row.payment_methods, PAYMENT_TYPES),
    unit_length_in: num(row.unit_length_in),
    unit_width_in: num(row.unit_width_in),
    unit_height_in: num(row.unit_height_in),
    unit_weight_lbs: num(row.unit_weight_lbs),
    box_length_in: num(row.box_length_in),
    box_width_in: num(row.box_width_in),
    box_height_in: num(row.box_height_in),
    box_capacity: num(row.box_capacity),
  };
  return {
    ...base,
    offer: productOffer(base.delivery_options, base.payment_methods, Boolean(row.seller_blocked), Boolean(row.seller_takes_cards)),
    status: String(row.status) as ProductStatus,
    published_at: iso(row.published_at),
    last_broadcast_at: iso(row.last_broadcast_at),
    last_broadcast_count: num(row.last_broadcast_count),
    last_broadcast_note: row.last_broadcast_note ? String(row.last_broadcast_note) : null,
    removed: Boolean(row.removed_at),
    images,
    image_url: images[0]?.url ?? null,
    missing_fields: missingProductFields({ ...base, image_count: images.length }),
    order_count: Number(row.order_count ?? 0),
    created_at: iso(row.created_at)!,
    updated_at: iso(row.updated_at)!,
  };
}

async function loadProducts(where: string, params: unknown[], order = "p.updated_at DESC"): Promise<Product[]> {
  const result = await pool.query(`${await selectProducts()} ${where} ORDER BY ${order}`, params);
  const images = await loadImages(result.rows.map((r) => Number(r.id)));
  return result.rows.map((row) => rowToProduct(row, images.get(Number(row.id)) ?? []));
}

export async function getProductById(id: number): Promise<Product | null> {
  const list = await loadProducts("WHERE p.id = $1", [id]);
  return list[0] ?? null;
}

async function requireOwned(id: number, viewer: Viewer): Promise<Product> {
  const product = await getProductById(id);
  if (!product || (product.removed && !viewer.isAdmin)) throw new ProductError("Listing not found", 404);
  if (!viewer.isAdmin && product.seller_user_id !== viewer.userId) {
    throw new ProductError("This listing belongs to another seller", 403);
  }
  return product;
}

/** Buyers see published or sold-out listings; the seller and admins see all of theirs. */
export async function getProductForViewer(id: number, viewer: Viewer): Promise<Product> {
  const product = await getProductById(id);
  if (!product || (product.removed && !viewer.isAdmin)) throw new ProductError("Listing not found", 404);
  const isOwner = product.seller_user_id === viewer.userId;
  if (!isOwner && !viewer.isAdmin && product.status !== "published" && product.status !== "sold_out") {
    throw new ProductError("This listing is not on sale right now", 404);
  }
  return product;
}

export async function getProductPreview(id: number): Promise<ProductPreview> {
  const product = await getProductById(id);
  if (!product || product.removed || product.status === "draft") {
    throw new ProductError("Listing not found", 404);
  }
  return {
    id: product.id,
    name: product.name,
    description: product.description,
    category: product.category,
    temperature: product.temperature,
    unit: product.unit,
    price: product.price,
    currency: product.currency,
    stock_qty: product.stock_qty,
    status: product.status,
    seller_name: product.seller_company || product.seller_name,
    harvest_date: product.harvest_date,
    harvest_slot: product.harvest_slot,
    time_slots: product.time_slots,
    images: product.images,
    image_url: product.image_url,
    available: product.status === "published" && product.stock_qty > 0 && product.offer.delivery_options.length > 0,
  };
}

export async function listMyProducts(sellerId: number): Promise<Product[]> {
  return loadProducts("WHERE p.seller_user_id = $1 AND p.removed_at IS NULL", [sellerId]);
}

export interface ProductCounts {
  total: number;
  draft: number;
  published: number;
  paused: number;
  sold_out: number;
}

export function countProducts(products: Product[]): ProductCounts {
  const counts: ProductCounts = { total: products.length, draft: 0, published: 0, paused: 0, sold_out: 0 };
  for (const p of products) counts[p.status] += 1;
  return counts;
}

export async function adminListProducts(filter: {
  search?: string;
  status?: ProductStatus;
  seller_id?: number;
  include_removed?: boolean;
}): Promise<Product[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (!filter.include_removed) where.push("p.removed_at IS NULL");
  if (filter.status) {
    params.push(filter.status);
    where.push(`p.status = $${params.length}`);
  }
  if (filter.seller_id) {
    params.push(filter.seller_id);
    where.push(`p.seller_user_id = $${params.length}`);
  }
  if (filter.search?.trim()) {
    params.push(`%${filter.search.trim().toLowerCase()}%`);
    where.push(
      `(LOWER(p.name) LIKE $${params.length} OR LOWER(u.full_name) LIKE $${params.length}
        OR LOWER(u.email) LIKE $${params.length} OR LOWER(u.company_name) LIKE $${params.length})`
    );
  }
  return loadProducts(where.length ? `WHERE ${where.join(" AND ")}` : "", params);
}

// ---------------------------------------------------------------------------
// Create / edit
// ---------------------------------------------------------------------------

const COLUMNS: (keyof ProductInput)[] = [
  "name",
  "description",
  "category",
  "temperature",
  "unit",
  "price",
  "currency",
  "stock_qty",
  "min_qty",
  "harvest_date",
  "harvest_slot",
  "time_slots",
  "pickup_address",
  "pickup_lat",
  "pickup_lng",
  "delivery_options",
  "payment_methods",
  "unit_length_in",
  "unit_width_in",
  "unit_height_in",
  "unit_weight_lbs",
  "box_length_in",
  "box_width_in",
  "box_height_in",
  "box_capacity",
];

function columnValue(key: keyof ProductInput, value: unknown): unknown {
  if (key === "delivery_options" || key === "payment_methods") {
    return JSON.stringify(Array.from(new Set(value as string[])));
  }
  if (key === "currency") return String(value ?? "USD").toUpperCase();
  return value;
}

/** The seller's time slots, from the list or from the one slot an older page sent. */
function withSlots(input: ProductInput): ProductInput {
  const sent = input.time_slots ?? (input.harvest_slot ? [input.harvest_slot] : undefined);
  if (!sent) return input;
  const time_slots = normalizeOfferSlots(sent);
  return { ...input, time_slots, harvest_slot: time_slots.length === 1 ? time_slots[0] : "anytime" };
}

/** Driver-carried payments only make sense when drivers deliver. */
function checkPaymentsFitDelivery(delivery: DeliveryOption[], payments: PaymentType[]): void {
  if (delivery.length > 0 && !delivery.includes("mdtms")) {
    const needsDriver = payments.filter((p) => DRIVER_PAYMENT_TYPES.includes(p));
    if (needsDriver.length > 0) {
      throw new ProductError(
        "Pay to Forwarder and Cash on Delivery need MDTMS delivery. Turn on delivery or choose Cash or Online.",
        422
      );
    }
  }
}

export async function createProduct(sellerId: number, input: ProductInput): Promise<Product> {
  if (!(await userHasRole(sellerId, "sender"))) {
    throw new ProductError("Add the Seller role to your account to post items", 403);
  }
  checkPaymentsFitDelivery(input.delivery_options ?? ["mdtms"], input.payment_methods ?? ["cod"]);
  const product: ProductInput = { ...withSlots(input), currency: input.currency ?? (await getPaymentSettings()).default_currency };
  const keys = COLUMNS.filter((k) => product[k] !== undefined);
  const cols = ["seller_user_id", ...keys];
  const values = [sellerId, ...keys.map((k) => columnValue(k, product[k]))];
  const placeholders = cols.map((c, i) =>
    c === "delivery_options" || c === "payment_methods" ? `$${i + 1}::jsonb` : `$${i + 1}`
  );
  const result = await pool.query(
    `INSERT INTO products (${cols.join(", ")}) VALUES (${placeholders.join(", ")}) RETURNING id`,
    values
  );
  return (await getProductById(Number(result.rows[0].id)))!;
}

export async function updateProduct(id: number, viewer: Viewer, sent: ProductInput): Promise<Product> {
  const input = withSlots(sent);
  const existing = await requireOwned(id, viewer);
  if (existing.removed) throw new ProductError("This listing was removed", 409);
  checkPaymentsFitDelivery(
    input.delivery_options ?? existing.delivery_options,
    input.payment_methods ?? existing.payment_methods
  );
  const keys = COLUMNS.filter((k) => input[k] !== undefined);
  if (keys.length > 0) {
    const sets = keys.map((k, i) =>
      k === "delivery_options" || k === "payment_methods" ? `${k} = $${i + 2}::jsonb` : `${k} = $${i + 2}`
    );
    await pool.query(
      `UPDATE products SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $1`,
      [id, ...keys.map((k) => columnValue(k, input[k]))]
    );
  }
  let product = (await getProductById(id))!;
  // A listing on sale that loses a needed field goes back to draft.
  if ((product.status === "published" || product.status === "paused") && product.missing_fields.length > 0) {
    await pool.query(`UPDATE products SET status = 'draft', updated_at = NOW() WHERE id = $1`, [id]);
    product = (await getProductById(id))!;
  } else {
    await syncSoldOut(id);
    product = (await getProductById(id))!;
  }
  return product;
}

/** published with no stock → sold_out; sold_out with stock → published. */
async function syncSoldOut(id: number, client: Pick<PoolClient, "query"> = pool): Promise<void> {
  await client.query(
    `UPDATE products
     SET status = CASE
           WHEN status = 'published' AND stock_qty <= 0 THEN 'sold_out'
           WHEN status = 'sold_out' AND stock_qty > 0 THEN 'published'
           ELSE status END,
         updated_at = NOW()
     WHERE id = $1 AND status IN ('published', 'sold_out')`,
    [id]
  );
}

export type ProductAction = "publish" | "pause";

export async function setProductStatus(id: number, viewer: Viewer, action: ProductAction): Promise<Product> {
  const product = await requireOwned(id, viewer);
  if (product.removed) throw new ProductError("This listing was removed", 409);
  if (action === "publish") {
    // Zero stock is "sold out" once on sale, but a new listing needs stock to start.
    const missing = [...product.missing_fields];
    if (product.status === "draft" && !(product.stock_qty > 0)) missing.push("stock_qty");
    if (missing.length > 0) {
      throw new ProductError("Fill in every field before publishing", 422, { missing_fields: missing });
    }
    if (product.offer.delivery_options.length === 0) throw new ProductError(NOTHING_TO_ORDER, 409);
    await pool.query(
      `UPDATE products
       SET status = CASE WHEN stock_qty > 0 THEN 'published' ELSE 'sold_out' END,
           published_at = COALESCE(published_at, NOW()), updated_at = NOW()
       WHERE id = $1`,
      [id]
    );
  } else {
    if (product.status === "draft") throw new ProductError("A draft is not on sale yet", 409);
    await pool.query(`UPDATE products SET status = 'paused', updated_at = NOW() WHERE id = $1`, [id]);
  }
  return (await getProductById(id))!;
}

/** Listings with orders are kept (marked removed) so the orders keep their history. */
export async function removeProduct(id: number, viewer: Viewer): Promise<{ removed: "deleted" | "hidden" }> {
  const product = await requireOwned(id, viewer);
  if (product.order_count > 0) {
    await pool.query(
      `UPDATE products SET removed_at = COALESCE(removed_at, NOW()), status = 'paused', updated_at = NOW()
       WHERE id = $1`,
      [id]
    );
    return { removed: "hidden" };
  }
  await pool.query(`DELETE FROM products WHERE id = $1`, [id]);
  return { removed: "deleted" };
}

// ---------------------------------------------------------------------------
// Stock (used by buyer orders)
// ---------------------------------------------------------------------------

/** Take stock for an accepted order. Fails if there is not enough left. */
export async function holdStock(client: Pick<PoolClient, "query">, productId: number, qty: number): Promise<void> {
  const result = await client.query(
    `UPDATE products SET stock_qty = stock_qty - $2, updated_at = NOW()
     WHERE id = $1 AND stock_qty >= $2 RETURNING id`,
    [productId, qty]
  );
  if (!result.rowCount) throw new ProductError("Not enough stock left for this order", 409);
  await syncSoldOut(productId, client);
}

/** Give stock back when an accepted order is cancelled. */
export async function releaseStock(client: Pick<PoolClient, "query">, productId: number, qty: number): Promise<void> {
  await client.query(`UPDATE products SET stock_qty = stock_qty + $2, updated_at = NOW() WHERE id = $1`, [
    productId,
    qty,
  ]);
  await syncSoldOut(productId, client);
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

export function parseImageDataUrl(dataUrl: string): { mime: string; data: Buffer } {
  const match = /^data:(image\/[a-z+.-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!match) throw new ProductError("Send the photo as a JPEG, PNG or WebP image", 400);
  const mime = match[1].toLowerCase();
  if (!IMAGE_MIME.has(mime)) throw new ProductError("Send the photo as a JPEG, PNG or WebP image", 400);
  const data = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (data.length === 0) throw new ProductError("The photo is empty", 400);
  if (data.length > MAX_IMAGE_BYTES) throw new ProductError("Photos must be 1.5 MB or smaller", 413);
  return { mime, data };
}

export async function addProductImage(id: number, viewer: Viewer, dataUrl: string): Promise<Product> {
  const product = await requireOwned(id, viewer);
  if (product.images.length >= MAX_PRODUCT_IMAGES) {
    throw new ProductError(`A listing can have at most ${MAX_PRODUCT_IMAGES} photos`, 409);
  }
  const { mime, data } = parseImageDataUrl(dataUrl);
  const next = product.images.reduce((max, img) => Math.max(max, img.position), -1) + 1;
  await pool.query(`INSERT INTO product_images (product_id, position, mime, data) VALUES ($1, $2, $3, $4)`, [
    id,
    next,
    mime,
    data,
  ]);
  await pool.query(`UPDATE products SET updated_at = NOW() WHERE id = $1`, [id]);
  return (await getProductById(id))!;
}

export async function removeProductImage(id: number, viewer: Viewer, imageId: number): Promise<Product> {
  await requireOwned(id, viewer);
  const result = await pool.query(`DELETE FROM product_images WHERE id = $1 AND product_id = $2`, [imageId, id]);
  if (!result.rowCount) throw new ProductError("Photo not found", 404);
  const product = (await getProductById(id))!;
  if ((product.status === "published" || product.status === "paused") && product.missing_fields.length > 0) {
    await pool.query(`UPDATE products SET status = 'draft', updated_at = NOW() WHERE id = $1`, [id]);
    return (await getProductById(id))!;
  }
  return product;
}

/** Make a photo the cover (first) photo. */
export async function setCoverImage(id: number, viewer: Viewer, imageId: number): Promise<Product> {
  const product = await requireOwned(id, viewer);
  if (!product.images.some((img) => img.id === imageId)) throw new ProductError("Photo not found", 404);
  const order = [imageId, ...product.images.map((img) => img.id).filter((x) => x !== imageId)];
  for (let i = 0; i < order.length; i += 1) {
    await pool.query(`UPDATE product_images SET position = $2 WHERE id = $1`, [order[i], i]);
  }
  return (await getProductById(id))!;
}

/** Photos are public by id: an <img> tag cannot send a sign-in token. */
export async function getProductImage(
  productId: number,
  imageId: number
): Promise<{ mime: string; data: Buffer } | null> {
  const result = await pool.query(
    `SELECT i.mime, i.data FROM product_images i
     JOIN products p ON p.id = i.product_id
     WHERE i.id = $1 AND i.product_id = $2`,
    [imageId, productId]
  );
  if (!result.rowCount) return null;
  return { mime: String(result.rows[0].mime), data: result.rows[0].data as Buffer };
}

// ---------------------------------------------------------------------------
// Share on Safe Zone Patrol (SERVICE message, topic Products)
// ---------------------------------------------------------------------------

export const BROADCAST_COOLDOWN_MINUTES = 10;

const UNIT_LABEL: Record<ProductUnit, string> = { kg: "kg", lb: "lb", each: "each", box: "box", meal: "meal" };

export function broadcastText(product: Product): string {
  const price = product.price != null ? `${product.currency} ${product.price.toFixed(2)} per ${UNIT_LABEL[product.unit]}` : "";
  const stock = `${product.stock_qty} ${UNIT_LABEL[product.unit]} available`;
  const prep = product.harvest_date
    ? `Prep date ${product.harvest_date}${product.time_slots.includes("anytime") ? "" : ` (${product.time_slots.join(", ")})`}`
    : "";
  const delivery = product.offer.delivery_options.includes("mdtms") ? "Delivered by MDTMS drivers" : "Pick up from the seller";
  const facts = [price, stock, prep, delivery].filter(Boolean).join(" · ");
  // The company, or the person when there is none, so buyers know who sells it.
  const seller = (product.seller_company || product.seller_name).trim();
  const details = [seller ? `Sold by ${seller}` : "", facts].filter(Boolean).join("\n");
  return [product.description.trim(), details].filter(Boolean).join("\n\n").slice(0, 2000);
}

export interface BroadcastResult {
  product: Product;
  delivered_count: number;
  note: string | null;
}

/** `apiBaseUrl` is this API's public address, so SZP apps can load the photos. */
export async function broadcastProduct(id: number, viewer: Viewer, apiBaseUrl: string): Promise<BroadcastResult> {
  const product = await requireOwned(id, viewer);
  if (product.status !== "published") {
    throw new ProductError("Only a published listing with stock can be shared", 409);
  }
  if (product.offer.delivery_options.length === 0) throw new ProductError(NOTHING_TO_ORDER, 409);
  if (product.last_broadcast_at) {
    const waitMs = Date.parse(product.last_broadcast_at) + BROADCAST_COOLDOWN_MINUTES * 60_000 - Date.now();
    if (waitMs > 0) {
      throw new ProductError(
        `This listing was shared a moment ago. Try again in ${Math.ceil(waitMs / 60_000)} minute(s).`,
        429
      );
    }
  }
  const seller = await pool.query(`SELECT szp_subject_id FROM users WHERE id = $1`, [product.seller_user_id]);
  const subjectId = seller.rows[0]?.szp_subject_id ? String(seller.rows[0].szp_subject_id) : "";
  if (!subjectId) {
    throw new ProductError(
      "Sign in once with Safe Zone Patrol to link your account, then share again.",
      409
    );
  }
  const config = getSzpConfig();
  if (!config) throw new ProductError("Sharing to Safe Zone Patrol is not set up on this server", 503);
  const siteUrl = config.redirectUri.replace(/\/auth\/szp\/callback$/, "");
  const base = apiBaseUrl.replace(/\/+$/, "");

  let response: globalThis.Response;
  try {
    response = await fetch(`${config.apiUrl}/mdtms/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        subject_id: subjectId,
        subject: product.name.slice(0, 200),
        subtopic: SZP_PRODUCT_SUBTOPIC[product.category],
        description: broadcastText(product),
        images: product.images.slice(0, 3).map((img) => `${base}${img.url}`),
        link_url: `${siteUrl}/p/${product.id}`,
        link_label: "View product",
        latitude: product.pickup_lat,
        longitude: product.pickup_lng,
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new ProductError("Could not reach Safe Zone Patrol. Please try again.", 502);
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  if (!response.ok) {
    const detail = (body.detail && typeof body.detail === "object" ? body.detail : body) as Record<string, unknown>;
    const message = String(detail.message ?? "Safe Zone Patrol refused the message");
    await pool.query(`UPDATE products SET last_broadcast_note = $2 WHERE id = $1`, [id, message.slice(0, 300)]);
    throw new ProductError(message, 502);
  }
  const delivered = Number(body.delivered_count ?? 0) || 0;
  const note = body.reason ? String(body.reason).slice(0, 300) : null;
  await pool.query(
    `UPDATE products SET last_broadcast_at = NOW(), last_broadcast_count = $2, last_broadcast_note = $3 WHERE id = $1`,
    [id, delivered, note]
  );
  return { product: (await getProductById(id))!, delivered_count: delivered, note };
}
