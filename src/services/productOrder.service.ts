import { latLngToCell } from "h3-js";
import { pool } from "../database";
import {
  DRIVER_PAYMENT_TYPES,
  buyerSlots,
  poundsPerUnit,
  type DeliveryOption,
  type PaymentType,
  type TimeSlot,
} from "../models/mdtms.model";
import type { OrderResponse } from "../models/order.model";
import {
  MAX_PACKAGES,
  rollupOrderTotalsFromPackages,
  totalPackageFactorForEntries,
  type OrderPackageEntry,
  type PackageType,
} from "../models/package.model";
import { askBuyerToPay, closePaymentPage, refundCancelledOrder, unpaidCardReason } from "./cardPayment.service";
import { notifyOrderAudience, notifyUsers, orderLinkFor } from "./notification.service";
import {
  ORDER_H3_RESOLUTION,
  OrderError,
  assertSellerMayDeliver,
  connectOrderAsSender,
  getOrderById,
  type OrderContext,
} from "./order.service";
import { ProductError, getProductById, holdStock, releaseStock, type Product } from "./product.service";
import { applyDeliverySchedule } from "./sellerOrder.service";
import { noteProgress } from "./shares.service";
import { sendSzpNotice } from "./szpNotice.service";
import { quantityText } from "../utils/format";

/**
 * Buyer orders placed from a seller's listing (Draft: Buyer "Send order").
 *
 * The order starts as AWAITING_CONNECT. When the seller accepts, the stock
 * is taken from the listing; a cancel gives it back. Orders the buyer picks
 * up skip the route steps and finish when the item is collected.
 */

export interface ProductOrderInput {
  product_id: number;
  quantity: number;
  payment_type: PaymentType;
  shipment_method: DeliveryOption;
  delivery_date: string;
  delivery_slot: TimeSlot;
  destination_address?: string;
  destination_lat?: number | null;
  destination_lng?: number | null;
  notes?: string;
}

const MAX_DAYS_AHEAD = 60;

function todayText(now = new Date()): string {
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${m}-${d}`;
}

function addDays(text: string, days: number): string {
  const date = new Date(`${text}T12:00:00`);
  date.setDate(date.getDate() + days);
  return todayText(date);
}

/** Size class for pricing, from the parcel's volume in cubic inches. */
export function packageTypeForSize(length: number, width: number, height: number): PackageType {
  const volume = length * width * height;
  if (volume <= 100) return "extra_small";
  if (volume <= 400) return "small";
  if (volume <= 900) return "medium_small";
  if (volume <= 2000) return "medium";
  if (volume <= 5000) return "medium_large";
  if (volume <= 15000) return "large";
  return "extra_large";
}

/**
 * For listings from before the shipping box, which only know the size of one
 * unit: listing × quantity as parcels. Whole units are stacked along the
 * shortest side into at most MAX_PACKAGES parcels; part units count as one.
 */
export function packagesForProduct(
  unit: { length: number; width: number; height: number; weight: number },
  quantity: number
): OrderPackageEntry[] {
  const units = Math.max(1, Math.ceil(quantity - 1e-9));
  const parcels = Math.min(MAX_PACKAGES, units);
  const base = Math.floor(units / parcels);
  const extra = units % parcels;
  const [a, b, c] = [unit.length, unit.width, unit.height].sort((x, y) => y - x);
  const entries: OrderPackageEntry[] = [];
  for (let i = 0; i < parcels; i += 1) {
    const n = base + (i < extra ? 1 : 0);
    const height = Math.round(c * n * 100) / 100;
    entries.push({
      package_type: packageTypeForSize(a, b, height),
      weight_lbs: Math.round(unit.weight * n * 1000) / 1000,
      package_length: a,
      package_width: b,
      package_height: height,
    });
  }
  return entries;
}

/** The box the seller ships in (inches) and how many of the listing's unit one box holds. */
export interface ShippingBox {
  length: number;
  width: number;
  height: number;
  capacity: number;
}

/** The listing fields an order's parcels come from. */
export type ListingPackaging = Pick<
  Product,
  | "unit"
  | "unit_length_in"
  | "unit_width_in"
  | "unit_height_in"
  | "unit_weight_lbs"
  | "box_length_in"
  | "box_width_in"
  | "box_height_in"
  | "box_capacity"
>;

/** The listing's shipping box, or null for a listing from before the seller gave one. */
export function shippingBox(p: ListingPackaging): ShippingBox | null {
  if (!p.box_length_in || !p.box_width_in || !p.box_height_in || !p.box_capacity) return null;
  return { length: p.box_length_in, width: p.box_width_in, height: p.box_height_in, capacity: p.box_capacity };
}

/** Boxes an order of `quantity` fills; a part-full box counts as one. */
export function boxesForQuantity(capacity: number, quantity: number): number {
  return Math.max(1, Math.ceil(quantity / capacity - 1e-9));
}

/**
 * Listing × quantity as the seller's own boxes: full boxes hold `capacity`
 * units and the last one holds the rest. Delivery takes at most MAX_PACKAGES
 * boxes (checked when ordering), so only a bigger pick-up order gets here
 * with more; it is kept as MAX_PACKAGES stacks of boxes, with the right totals.
 */
export function packagesForBoxes(box: ShippingBox, lbsPerUnit: number, quantity: number): OrderPackageEntry[] {
  const [a, b, c] = [box.length, box.width, box.height].sort((x, y) => y - x);
  const boxes = boxesForQuantity(box.capacity, quantity);
  const stacks = Math.min(MAX_PACKAGES, boxes);
  const base = Math.floor(boxes / stacks);
  const extra = boxes % stacks;
  const entries: OrderPackageEntry[] = [];
  let before = 0;
  for (let i = 0; i < stacks; i += 1) {
    const n = base + (i < extra ? 1 : 0);
    const units = Math.min(quantity, (before + n) * box.capacity) - before * box.capacity;
    const height = Math.round(c * n * 100) / 100;
    entries.push({
      package_type: packageTypeForSize(a, b, height),
      weight_lbs: Math.round(units * lbsPerUnit * 1000) / 1000,
      package_length: a,
      package_width: b,
      package_height: height,
    });
    before += n;
  }
  return entries;
}

/** An order's parcels: the seller's boxes, or for an older listing the size of one unit. */
export function packagesForListing(p: ListingPackaging, quantity: number): OrderPackageEntry[] {
  const box = shippingBox(p);
  if (box) return packagesForBoxes(box, poundsPerUnit(p.unit, p.unit_weight_lbs) ?? 1, quantity);
  return packagesForProduct(
    {
      length: p.unit_length_in ?? 1,
      width: p.unit_width_in ?? 1,
      height: p.unit_height_in ?? 1,
      weight: p.unit_weight_lbs ?? 1,
    },
    quantity
  );
}

/** Why one delivery cannot carry `quantity` (more than MAX_PACKAGES boxes), or null when it fits. */
export function tooBigForDelivery(p: ListingPackaging, quantity: number): string | null {
  const box = shippingBox(p);
  if (!box || boxesForQuantity(box.capacity, quantity) <= MAX_PACKAGES) return null;
  const most = quantityText(Math.round(MAX_PACKAGES * box.capacity * 1000) / 1000, p.unit);
  return `One delivery takes up to ${MAX_PACKAGES} of the seller's boxes, which is ${most}.`;
}

/** The listing can be delivered: it has a shipping box and a weight, or an older listing's size of one unit. */
function hasPackageSize(p: ListingPackaging): boolean {
  if (shippingBox(p)) return poundsPerUnit(p.unit, p.unit_weight_lbs) != null;
  return p.unit_length_in != null && p.unit_width_in != null && p.unit_height_in != null && p.unit_weight_lbs != null;
}

function checkOrderAgainstListing(product: Product, input: ProductOrderInput, today: string): void {
  if (product.status !== "published") {
    throw new OrderError(product.status === "sold_out" ? "This item is sold out" : "This item is not on sale right now", 409);
  }
  if (!(input.quantity > 0)) throw new OrderError("Choose how many you want", 400);
  if (input.quantity < product.min_qty) {
    throw new OrderError(`The smallest order is ${product.min_qty} ${product.unit}`, 422);
  }
  if (input.quantity > product.stock_qty) {
    throw new OrderError(`Only ${product.stock_qty} ${product.unit} left`, 409);
  }
  const { offer } = product;
  if (offer.delivery_options.length === 0) throw new OrderError("This item cannot be ordered right now", 409);
  if (!offer.delivery_options.includes(input.shipment_method)) {
    throw new OrderError(
      product.delivery_options.includes(input.shipment_method)
        ? "This seller only offers pick-up right now"
        : "The seller does not offer this shipment method",
      422
    );
  }
  if (!offer.payment_methods.includes(input.payment_type)) {
    throw new OrderError(
      product.payment_methods.includes(input.payment_type)
        ? "This seller only takes cash right now"
        : "The seller does not accept this payment type",
      422
    );
  }
  if (input.shipment_method === "pickup" && DRIVER_PAYMENT_TYPES.includes(input.payment_type)) {
    throw new OrderError("Pay to Forwarder and Cash on Delivery need MDTMS delivery", 422);
  }
  if (input.delivery_date < today) throw new OrderError("Choose a delivery date from today on", 422);
  if (product.harvest_date && input.delivery_date < product.harvest_date) {
    throw new OrderError(`This item is ready from ${product.harvest_date}`, 422);
  }
  const slots = buyerSlots(product.time_slots);
  if (!slots.includes(input.delivery_slot)) {
    throw new OrderError(`Choose one of the seller's time slots: ${slots.join(", ")}`, 422);
  }
  if (input.delivery_date > addDays(today, MAX_DAYS_AHEAD)) {
    throw new OrderError(`Choose a date within ${MAX_DAYS_AHEAD} days`, 422);
  }
  if (input.shipment_method === "mdtms") {
    if (input.destination_lat == null || input.destination_lng == null || !input.destination_address?.trim()) {
      throw new OrderError("Pin the delivery address on the map", 422);
    }
    if (!hasPackageSize(product)) {
      throw new OrderError("This listing has no package size, so it cannot be delivered", 409);
    }
    const tooBig = tooBigForDelivery(product, input.quantity);
    if (tooBig) throw new OrderError(`${tooBig} Order less, or place a second order for the rest.`, 422);
  }
}

function h3(lat: number | null | undefined, lng: number | null | undefined): string | null {
  if (lat == null || lng == null) return null;
  try {
    return latLngToCell(lat, lng, ORDER_H3_RESOLUTION);
  } catch {
    return null;
  }
}

/** Ordering makes the account a Buyer, if it was not one yet. */
async function ensureBuyerRole(userId: number): Promise<void> {
  await pool.query(`INSERT INTO user_roles (user_id, role) VALUES ($1, 'receiver') ON CONFLICT DO NOTHING`, [
    userId,
  ]);
}

export async function createOrderFromProduct(buyerId: number, input: ProductOrderInput): Promise<OrderResponse> {
  const product = await getProductById(input.product_id);
  if (!product || product.removed) throw new OrderError("Listing not found", 404);
  if (product.seller_user_id === buyerId) throw new OrderError("You cannot order your own item", 403);
  checkOrderAgainstListing(product, input, todayText());

  const buyer = await pool.query(`SELECT full_name, phone, address FROM users WHERE id = $1`, [buyerId]);
  const b = buyer.rows[0] ?? {};
  const seller = await pool.query(`SELECT phone, address FROM users WHERE id = $1`, [product.seller_user_id]);
  const s = seller.rows[0] ?? {};

  const delivered = input.shipment_method === "mdtms";
  const destination = delivered
    ? { address: input.destination_address!.trim(), lat: input.destination_lat!, lng: input.destination_lng! }
    : { address: product.pickup_address, lat: product.pickup_lat, lng: product.pickup_lng };
  const packages = packagesForListing(product, input.quantity);
  const totals = rollupOrderTotalsFromPackages(packages);
  const goodsTotal = Math.round((product.price ?? 0) * input.quantity * 100) / 100;
  const description = `${product.name} × ${input.quantity} ${product.unit}`;

  const inserted = await pool.query(
    `INSERT INTO orders
       (sender_user_id, receiver_user_id, sender_address, sender_billing_address, sender_lat, sender_lng,
        destination_address, receiver_billing_address, destination_lat, destination_lng,
        receiver_phone, notes, pickup_h3, delivery_h3, h3_resolution,
        source_name, source_contact, payment_method, shipping_method, package_description,
        package_type, packages, package_factor, payment_packages,
        weight_kg, weight_lbs, package_weight_unit, package_length, package_width, package_height,
        package_dimension_unit, dimensions, status, tracking_status, submitted_at,
        product_id, product_qty, unit_price, goods_total, currency,
        delivery_date, delivery_slot, temperature, card_payment)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
             $16, $17, $18, $19, $20, $21, $22::jsonb, $23, '[]'::jsonb,
             $24, $24, 'lb', $25, $26, $27, 'in', $28, 'submitted', 'AWAITING_CONNECT', NOW(),
             $29, $30, $31, $32, $33, $34, $35, $36, $37)
     RETURNING id`,
    [
      product.seller_user_id,
      buyerId,
      product.pickup_address,
      String(s.address ?? ""),
      product.pickup_lat,
      product.pickup_lng,
      destination.address,
      String(b.address ?? ""),
      destination.lat,
      destination.lng,
      String(b.phone ?? ""),
      (input.notes ?? "").trim().slice(0, 1000),
      h3(product.pickup_lat, product.pickup_lng),
      h3(destination.lat, destination.lng),
      ORDER_H3_RESOLUTION,
      product.seller_company || product.seller_name,
      String(s.phone ?? ""),
      input.payment_type,
      input.shipment_method,
      description,
      packages[0].package_type,
      JSON.stringify(packages),
      totalPackageFactorForEntries(packages),
      totals.weight_lbs,
      totals.package_length,
      totals.package_width,
      totals.package_height,
      totals.dimensions,
      product.id,
      input.quantity,
      product.price,
      goodsTotal,
      product.currency,
      input.delivery_date,
      input.delivery_slot,
      product.temperature,
      input.payment_type === "online" && product.offer.card,
    ]
  );
  const orderId = Number(inserted.rows[0].id);
  await pool.query(`INSERT INTO order_status_history (order_id, status, updated_by) VALUES ($1, 'AWAITING_CONNECT', $2)`, [
    orderId,
    buyerId,
  ]);
  await ensureBuyerRole(buyerId);

  const sellerText = `${String(b.full_name ?? "A buyer")} ordered ${quantityText(input.quantity, product.unit)} of ${product.name} for ${input.delivery_date}.`;
  await notifyUsers({
    user_ids: [product.seller_user_id],
    order_id: orderId,
    type: "order_request",
    title: "New order",
    body: sellerText,
    link: orderLinkFor("seller", orderId),
  }).catch((err) => console.error("[notifications] product order failed:", err));
  void sendSzpNotice({
    user_id: product.seller_user_id,
    title: `New order #${orderId}`,
    body: sellerText,
    path: orderLinkFor("seller", orderId),
  });

  const created = await getOrderById(orderId, { userId: buyerId, role: "receiver" });
  if (!created) throw new OrderError("Failed to load the new order", 500);
  return created;
}

/** Seller accepts: take the stock. Called inside the connect step. */
export async function holdStockForOrder(orderId: number): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const row = await client.query(
      `SELECT product_id, product_qty, stock_held FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId]
    );
    const order = row.rows[0];
    if (order && order.product_id != null && order.product_qty != null && !order.stock_held) {
      try {
        await holdStock(client, Number(order.product_id), Number(order.product_qty));
      } catch (err) {
        if (err instanceof ProductError) throw new OrderError(err.message, err.status);
        throw err;
      }
      await client.query(`UPDATE orders SET stock_held = TRUE WHERE id = $1`, [orderId]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Seller accepts an order. For a listing order the stock is taken first; if
 * accepting then fails, the stock goes back.
 */
export async function acceptOrder(orderId: number, ctx: OrderContext): Promise<OrderResponse> {
  const order = await getOrderById(orderId, ctx);
  if (!order) throw new OrderError("Order not found", 404);
  if (!order.product || order.tracking_status !== "AWAITING_CONNECT") {
    return connectOrderAsSender(orderId, ctx);
  }
  if (ctx.role !== "admin" && !(ctx.role === "sender" && order.sender_user_id === ctx.userId)) {
    throw new OrderError("Only the seller can accept this order", 403);
  }
  await assertSellerMayDeliver(order, ctx);
  await holdStockForOrder(orderId);
  try {
    // Routes are searched for the buyer's delivery day and slot.
    await applyDeliverySchedule(order);
    const accepted = await connectOrderAsSender(orderId, ctx);
    // A pick-up order has no drivers to wait for, so the buyer can pay now.
    if (accepted.card_due) await askBuyerToPay(orderId).catch((err) => console.error("[payments] buyer not asked to pay:", err));
    return accepted;
  } catch (err) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const held = await client.query(
        `UPDATE orders SET stock_held = FALSE WHERE id = $1 AND stock_held RETURNING product_id, product_qty`,
        [orderId]
      );
      if (held.rowCount) {
        await releaseStock(client, Number(held.rows[0].product_id), Number(held.rows[0].product_qty));
      }
      await client.query("COMMIT");
    } catch {
      await client.query("ROLLBACK").catch(() => undefined);
    } finally {
      client.release();
    }
    throw err;
  }
}

/** Statuses where the order can still be called off without disturbing a moving shipment. */
const CANCELLABLE = new Set(["AWAITING_CONNECT", "CONFIRMED", "ROUTES_IN_PROGRESS", "ROUTES_READY"]);

export async function cancelOrder(orderId: number, ctx: OrderContext, reason: string): Promise<OrderResponse> {
  const order = await getOrderById(orderId, ctx);
  if (!order) throw new OrderError("Order not found", 404);
  const isBuyer = ctx.role === "receiver" && order.receiver_user_id === ctx.userId;
  const isSeller = ctx.role === "sender" && order.sender_user_id === ctx.userId;
  const isAdmin = ctx.role === "admin";
  if (!isBuyer && !isSeller && !isAdmin) throw new OrderError("Only the buyer, seller or an admin can cancel", 403);
  if (order.tracking_status === "CANCELLED") throw new OrderError("This order is already cancelled", 409);
  const unpaidCard = order.card_payment && order.payment_status === "unpaid";
  const paidCard = order.card_payment && order.payment_status === "paid";
  if (!isAdmin) {
    // A pick-up order waiting at the seller has nothing on the road yet.
    const waitingForBuyer = order.shipping_method === "pickup" && order.tracking_status === "PICKUP_AVAILABLE";
    if (!CANCELLABLE.has(order.tracking_status) && !waitingForBuyer) {
      throw new OrderError("The shipment is already on its way. Ask the System Admin to cancel it.", 409);
    }
    if (paidCard && order.shipping_method !== "pickup") {
      throw new OrderError("This order is paid. Ask the System Admin to cancel it; the money then goes back to the buyer's card.", 409);
    }
    if (paidCard && isBuyer) {
      throw new OrderError("You have paid for this order. Ask the seller to cancel it; the money then goes back to your card.", 409);
    }
    // Until the buyer has paid by card nothing leaves, so both sides can still step back.
    if (order.route_selection_status === "confirmed" && !unpaidCard) {
      throw new OrderError("Every driver has confirmed. Ask the System Admin to cancel it.", 409);
    }
  } else if (order.tracking_status === "DELIVERED") {
    throw new OrderError("A delivered order cannot be cancelled", 409);
  }

  const justPaid = () => new OrderError("The buyer paid a moment ago. Look at the order again before you cancel it.", 409);
  if (unpaidCard) {
    // If Stripe cannot be reached, a late payment is sent back by itself.
    const page = await closePaymentPage(orderId).catch((err) => console.error("[payments] payment page not closed:", err));
    if (page === "paid") throw justPaid();
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query(
      `SELECT product_id, product_qty, stock_held, payment_status, tracking_status FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId]
    );
    const row = locked.rows[0];
    if (unpaidCard && row?.payment_status !== "unpaid") throw justPaid();
    if (["DELIVERED", "CANCELLED"].includes(String(row?.tracking_status))) {
      throw new OrderError("This order was closed a moment ago", 409);
    }
    if (row?.stock_held && row.product_id != null) {
      await releaseStock(client, Number(row.product_id), Number(row.product_qty));
    }
    await client.query(
      `UPDATE orders SET tracking_status = 'CANCELLED', stock_held = FALSE, cancelled_at = NOW(),
              cancelled_by = $2, cancel_reason = $3, updated_at = NOW()
       WHERE id = $1`,
      [orderId, ctx.userId, reason.trim().slice(0, 500) || null]
    );
    await client.query(`UPDATE route_selections SET status = 'rejected', updated_at = NOW() WHERE order_id = $1`, [orderId]);
    await client.query(`INSERT INTO order_status_history (order_id, status, updated_by) VALUES ($1, 'CANCELLED', $2)`, [
      orderId,
      ctx.userId,
    ]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  if (paidCard) {
    // Tried again by itself when this fails.
    await refundCancelledOrder(orderId, ctx.userId).catch((err) => console.error("[refunds] cancelled order not refunded yet:", err));
  }

  try {
    const { cancelBookingsForOrder } = await import("./pitstopBooking.service");
    await cancelBookingsForOrder(orderId, ctx.userId);
  } catch (err) {
    console.error("[pitstop] could not cancel the order's bookings:", err);
  }

  // Tell the other side, every driver already asked, and admins when an admin cancels.
  const drivers = await pool.query(
    `SELECT DISTINCT sc.transporter_id FROM route_segment_costs sc
     JOIN order_routes r ON r.id = sc.route_id
     WHERE r.order_id = $1 AND sc.transporter_id IS NOT NULL`,
    [orderId]
  );
  const who = isBuyer ? "The buyer" : isSeller ? "The seller" : "The System Admin";
  const cancelText = `${who} cancelled order #${orderId}${reason.trim() ? `: ${reason.trim()}` : "."}`;
  await notifyOrderAudience({
    order_id: orderId,
    type: "order_request",
    title: `Order #${orderId} cancelled`,
    body: cancelText,
    seller_id: order.sender_user_id,
    buyer_id: order.receiver_user_id,
    driver_ids: drivers.rows.map((r) => Number(r.transporter_id)),
    include_admins: isAdmin,
    exclude_user_id: ctx.userId,
  }).catch((err) => console.error("[notifications] cancel failed:", err));
  if (isBuyer && order.sender_user_id) {
    void sendSzpNotice({
      user_id: order.sender_user_id,
      title: `Order #${orderId} cancelled`,
      body: cancelText,
      path: orderLinkFor("seller", orderId),
    });
  }

  const refreshed = await getOrderById(orderId, ctx);
  if (!refreshed) throw new OrderError("Failed to load order", 500);
  return refreshed;
}

/** Pick-up orders: the seller (or buyer) marks the item collected. */
export async function markCollected(orderId: number, ctx: OrderContext): Promise<OrderResponse> {
  const order = await getOrderById(orderId, ctx);
  if (!order) throw new OrderError("Order not found", 404);
  if (order.shipping_method !== "pickup") throw new OrderError("Only pick-up orders are collected", 409);
  const allowed =
    ctx.role === "admin" ||
    (ctx.role === "sender" && order.sender_user_id === ctx.userId) ||
    (ctx.role === "receiver" && order.receiver_user_id === ctx.userId);
  if (!allowed) throw new OrderError("Forbidden", 403);
  if (order.tracking_status !== "CONFIRMED" && order.tracking_status !== "PICKUP_AVAILABLE") {
    throw new OrderError("The seller has to accept the order first", 409);
  }
  const unpaid = await unpaidCardReason(orderId);
  if (unpaid) throw new OrderError(unpaid, 409);
  if (order.card_payment && ctx.role === "sender") {
    throw new OrderError("Ask the buyer for the delivery code of this order, and enter it to close the order.", 409);
  }
  return finishCollection(order, ctx);
}

/** Closes a pick-up order: the buyer has the goods. */
export async function finishCollection(order: OrderResponse, ctx: OrderContext): Promise<OrderResponse> {
  const orderId = order.id;
  const closed = await pool.query(
    `UPDATE orders SET tracking_status = 'DELIVERED', status = 'received', received_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND tracking_status IN ('CONFIRMED', 'PICKUP_AVAILABLE')`,
    [orderId]
  );
  if (!closed.rowCount) throw new OrderError("This order is already closed", 409);
  await pool.query(`INSERT INTO order_status_history (order_id, status, updated_by) VALUES ($1, 'DELIVERED', $2)`, [
    orderId,
    ctx.userId,
  ]);
  await noteProgress(orderId);
  await notifyOrderAudience({
    order_id: orderId,
    type: "order_request",
    title: `Order #${orderId} collected`,
    body: `${order.product?.name ?? "The item"} was collected.`,
    seller_id: order.sender_user_id,
    buyer_id: order.receiver_user_id,
    exclude_user_id: ctx.userId,
  }).catch((err) => console.error("[notifications] collected failed:", err));
  const refreshed = await getOrderById(orderId, ctx);
  if (!refreshed) throw new OrderError("Failed to load order", 500);
  return refreshed;
}
