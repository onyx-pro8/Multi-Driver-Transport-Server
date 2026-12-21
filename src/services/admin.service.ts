import { pool } from "../database";
import { TIME_SLOTS, type TimeSlot } from "../models/mdtms.model";
import type { OrderResponse } from "../models/order.model";
import { rollupOrderTotalsFromPackages, totalPackageFactorForEntries } from "../models/package.model";
import type { DriverApprovalStatus } from "../models/user.model";
import { USER_ROLES, type UserRole } from "../models/userRole.model";
import { quantityText } from "../utils/format";
import { listAuditEntries, logAdminAction, type AuditEntry } from "./adminAudit.service";
import { askBuyerToPay, closePaymentPage } from "./cardPayment.service";
import { driverWaitingSql } from "./driverApproval.service";
import { notifyOrderAudience, notifyUsers } from "./notification.service";
import { getOrderById, type OrderContext } from "./order.service";
import { getOrderRouteLockInfo } from "./orderRouteLock.service";
import { listMyStorages, type PitStopStorage } from "./pitstop.service";
import { holdStock, productImageUrl, releaseStock } from "./product.service";
import { cancelOrder, packagesForListing, tooBigForDelivery, type ListingPackaging } from "./productOrder.service";
import { ratingSummary, ratingsFor, type RatingEntry, type RatingSummary, type RatingTargetType } from "./rating.service";
import { scheduleForDelivery } from "./sellerOrder.service";

/**
 * The System Admin's tools (Draft: "Admin" rows for every participant):
 * every account with a tab per role, every order with view / change / delete,
 * and a log of what the admin changed.
 *
 * Deleting is safe: the order is cancelled (stock and Pit-Stop bookings are
 * handled as for any cancel), hidden from everyone but admins, and logged.
 * It can be restored, and stays cancelled.
 */

export class AdminError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const ACTIVE_ORDER = ["AWAITING_CONNECT", "CONFIRMED", "ROUTES_IN_PROGRESS", "ROUTES_READY", "PICKUP_AVAILABLE"];
const ON_THE_ROAD = ["PICKED_UP", "IN_TRANSIT", "PAYMENT_DELIVERED"];
const CLOSED = ["CANCELLED", "REJECTED"];
const BEFORE_ROUTE = new Set(["AWAITING_CONNECT", "CONFIRMED", "ROUTES_IN_PROGRESS", "ROUTES_READY"]);
const WHOLE_UNITS = new Set(["each", "box", "meal"]);
const SLOT_NAMES: Record<TimeSlot, string> = { morning: "Morning", noon: "Noon", evening: "Evening", anytime: "Anytime" };

function sqlList(values: string[]): string {
  return values.map((v) => `'${v}'`).join(", ");
}

function iso(value: unknown): string | null {
  return value ? new Date(String(value)).toISOString() : null;
}

function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** "1.5" for a LIKE search: lower case, with % and _ taken literally. */
function likeTerm(q: string): string {
  return `%${q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** "#12", "12" or "PKG-00012" -> 12. */
function orderIdFrom(q: string): number | null {
  const m = /^(?:#|pkg-?)?0*(\d{1,9})$/i.exec(q.trim());
  return m ? Number(m[1]) : null;
}

function localToday(now = new Date()): string {
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${m}-${d}`;
}

function dayText(date: string | null): string {
  if (!date) return "no day";
  const d = new Date(`${date}T12:00:00`);
  return Number.isNaN(d.getTime())
    ? date
    : d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

// ---------------------------------------------------------------------------
// Orders: one row shape for every admin list
// ---------------------------------------------------------------------------

export interface AdminOrderRow {
  id: number;
  title: string;
  /** The listing's cover photo, when it has one. */
  image_url: string | null;
  /** The listing's category, for a stock photo when there is no cover. */
  category: string | null;
  quantity_text: string | null;
  seller_id: number;
  seller_name: string;
  buyer_id: number;
  buyer_name: string;
  tracking_status: string;
  shipping_method: string;
  payment_method: string;
  payment_status: string;
  goods_total: number | null;
  currency: string;
  delivery_date: string | null;
  delivery_slot: string | null;
  created_at: string;
  updated_at: string;
  cancelled_at: string | null;
  deleted_at: string | null;
  delete_reason: string | null;
  deleted_by_name: string | null;
}

const ORDER_ROW_SELECT = `
  SELECT o.id, o.sender_user_id, o.receiver_user_id, o.tracking_status, o.shipping_method, o.payment_method,
         o.payment_status, o.goods_total, o.currency, to_char(o.delivery_date, 'YYYY-MM-DD') AS delivery_date,
         o.delivery_slot, o.created_at, o.updated_at, o.cancelled_at, o.deleted_at, o.delete_reason, o.product_qty,
         COALESCE(p.name, NULLIF(o.package_description, ''), 'Order #' || o.id) AS title, p.unit,
         p.id AS cover_product_id, p.category AS product_category,
         (SELECT pi.id FROM product_images pi WHERE pi.product_id = p.id ORDER BY pi.position, pi.id LIMIT 1) AS cover_image_id,
         su.full_name AS seller_name, bu.full_name AS buyer_name, du.full_name AS deleted_by_name
  FROM orders o
  LEFT JOIN products p ON p.id = o.product_id
  JOIN users su ON su.id = o.sender_user_id
  JOIN users bu ON bu.id = o.receiver_user_id
  LEFT JOIN users du ON du.id = o.deleted_by
`;

function toOrderRow(r: Record<string, unknown>): AdminOrderRow {
  const qty = num(r.product_qty);
  return {
    id: Number(r.id),
    title: String(r.title ?? `Order #${r.id}`),
    image_url: r.cover_image_id != null ? productImageUrl(Number(r.cover_product_id), Number(r.cover_image_id)) : null,
    category: r.product_category != null ? String(r.product_category) : null,
    quantity_text: qty == null ? null : quantityText(qty, r.unit == null ? null : String(r.unit)),
    seller_id: Number(r.sender_user_id),
    seller_name: String(r.seller_name ?? ""),
    buyer_id: Number(r.receiver_user_id),
    buyer_name: String(r.buyer_name ?? ""),
    tracking_status: String(r.tracking_status ?? ""),
    shipping_method: String(r.shipping_method ?? ""),
    payment_method: String(r.payment_method ?? ""),
    payment_status: String(r.payment_status ?? "unpaid"),
    goods_total: num(r.goods_total),
    currency: String(r.currency ?? "USD"),
    delivery_date: r.delivery_date == null ? null : String(r.delivery_date),
    delivery_slot: r.delivery_slot == null ? null : String(r.delivery_slot),
    created_at: iso(r.created_at)!,
    updated_at: iso(r.updated_at)!,
    cancelled_at: iso(r.cancelled_at),
    deleted_at: iso(r.deleted_at),
    delete_reason: r.delete_reason == null ? null : String(r.delete_reason),
    deleted_by_name: r.deleted_by_name == null ? null : String(r.deleted_by_name),
  };
}

export const ADMIN_ORDER_VIEWS = ["open", "on_the_road", "delivered", "closed", "deleted", "all"] as const;
export type AdminOrderView = (typeof ADMIN_ORDER_VIEWS)[number];

const VIEW_SQL: Record<AdminOrderView, string> = {
  open: `o.deleted_at IS NULL AND o.tracking_status IN (${sqlList(ACTIVE_ORDER)})`,
  on_the_road: `o.deleted_at IS NULL AND o.tracking_status IN (${sqlList(ON_THE_ROAD)})`,
  delivered: `o.deleted_at IS NULL AND o.tracking_status = 'DELIVERED'`,
  closed: `o.deleted_at IS NULL AND o.tracking_status IN (${sqlList(CLOSED)})`,
  deleted: `o.deleted_at IS NOT NULL`,
  all: `o.deleted_at IS NULL`,
};

export interface AdminOrderList {
  items: AdminOrderRow[];
  total: number;
  page: number;
  page_size: number;
  view_counts: Record<AdminOrderView, number>;
}

export async function listOrdersForAdmin(filter: {
  q?: string;
  view?: AdminOrderView;
  page?: number;
  pageSize?: number;
}): Promise<AdminOrderList> {
  const view = filter.view ?? "all";
  const pageSize = Math.min(Math.max(Math.trunc(filter.pageSize ?? 25), 1), 100);
  const page = Math.max(Math.trunc(filter.page ?? 1), 1);
  const params: unknown[] = [];
  let search = "TRUE";
  const q = filter.q?.trim() ?? "";
  if (q) {
    params.push(likeTerm(q));
    const text = `$${params.length}`;
    const parts = [
      `LOWER(COALESCE(p.name, o.package_description, '')) LIKE ${text}`,
      `LOWER(su.full_name) LIKE ${text}`,
      `LOWER(su.email) LIKE ${text}`,
      `LOWER(bu.full_name) LIKE ${text}`,
      `LOWER(bu.email) LIKE ${text}`,
    ];
    const id = orderIdFrom(q);
    if (id != null) {
      params.push(id);
      parts.push(`o.id = $${params.length}`);
    }
    search = `(${parts.join(" OR ")})`;
  }
  const from = `FROM orders o
    LEFT JOIN products p ON p.id = o.product_id
    JOIN users su ON su.id = o.sender_user_id
    JOIN users bu ON bu.id = o.receiver_user_id`;
  const counts = await pool.query(
    `SELECT ${ADMIN_ORDER_VIEWS.map((v) => `COUNT(*) FILTER (WHERE ${VIEW_SQL[v]})::int AS ${v}`).join(", ")}
     ${from} WHERE ${search}`,
    params
  );
  const view_counts = Object.fromEntries(
    ADMIN_ORDER_VIEWS.map((v) => [v, Number(counts.rows[0]?.[v] ?? 0)])
  ) as Record<AdminOrderView, number>;

  const pageParams = [...params, pageSize, (page - 1) * pageSize];
  const rows = await pool.query(
    `${ORDER_ROW_SELECT}
     WHERE ${search} AND ${VIEW_SQL[view]}
     ORDER BY o.created_at DESC, o.id DESC
     LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
    pageParams
  );
  return {
    items: rows.rows.map(toOrderRow),
    total: view_counts[view],
    page,
    page_size: pageSize,
    view_counts,
  };
}

async function ordersWhere(where: string, params: unknown[], limit = 50): Promise<AdminOrderRow[]> {
  const result = await pool.query(
    `${ORDER_ROW_SELECT} WHERE ${where} ORDER BY o.created_at DESC, o.id DESC LIMIT ${limit}`,
    params
  );
  return result.rows.map(toOrderRow);
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export interface AdminUserStats {
  sales: number;
  purchases: number;
  deliveries: number;
  storages: number;
  listings: number;
  zones: number;
  /** Average of the ratings given to this account as a driver or Pit-Stop, 1 decimal. */
  rating: number | null;
  ratings: number;
}

export interface AdminUserSummary {
  id: number;
  full_name: string;
  company_name: string;
  email: string;
  phone: string;
  /** Profile photo address, '' when there is none. */
  avatar_url: string;
  roles: UserRole[];
  active_role: UserRole;
  is_active: boolean;
  suspended_at: string | null;
  suspend_reason: string | null;
  szp_linked: boolean;
  created_at: string;
  stats: AdminUserStats;
  /** The System Admin's decision on a driver; null for accounts that are not drivers. */
  driver_approval: AdminDriverApproval | null;
}

export interface AdminDriverApproval {
  status: DriverApprovalStatus;
  /** Why a driver was not approved, or a note with the approval. */
  note: string | null;
  /** Null for drivers approved automatically, who joined before approval began. */
  reviewed_at: string | null;
}

export interface AdminUserList {
  items: AdminUserSummary[];
  total: number;
  page: number;
  page_size: number;
  role_counts: Record<"all" | UserRole, number>;
}

const USER_SELECT = `
  SELECT u.id, u.full_name, u.company_name, u.email, u.phone, u.address, u.avatar_url, u.role, u.is_active, u.suspended_at,
         u.suspend_reason, u.szp_subject_id, u.trustworthiness, u.roles_chosen, u.created_at, u.updated_at,
         ARRAY(SELECT ur.role FROM user_roles ur WHERE ur.user_id = u.id ORDER BY ur.role) AS roles,
         (SELECT COUNT(*)::int FROM orders o WHERE o.sender_user_id = u.id AND o.deleted_at IS NULL) AS sales,
         (SELECT COUNT(*)::int FROM orders o WHERE o.receiver_user_id = u.id AND o.deleted_at IS NULL) AS purchases,
         (SELECT COUNT(DISTINCT r.order_id)::int
            FROM route_segment_costs sc
            JOIN order_routes r ON r.id = sc.route_id
            JOIN route_selections rs ON rs.selected_route_id = r.id AND rs.status = 'confirmed'
            WHERE sc.transporter_id = u.id) AS deliveries,
         (SELECT COUNT(*)::int FROM pitstop_storages s WHERE s.owner_user_id = u.id) AS storages,
         (SELECT COUNT(*)::int FROM products p WHERE p.seller_user_id = u.id AND p.removed_at IS NULL) AS listings,
         (SELECT COUNT(*)::int FROM driver_zones z WHERE z.owner_user_id = u.id) AS zones,
         (SELECT ROUND(AVG(rt.score)::numeric, 1) FROM ratings rt WHERE rt.target_user_id = u.id) AS rating_avg,
         (SELECT COUNT(*)::int FROM ratings rt WHERE rt.target_user_id = u.id) AS rating_count,
         da.status AS driver_status, da.note AS driver_note, da.reviewed_at AS driver_reviewed_at
  FROM users u
  LEFT JOIN driver_approvals da ON da.user_id = u.id
`;

function toUserSummary(r: Record<string, unknown>): AdminUserSummary {
  const roles = (Array.isArray(r.roles) ? r.roles.map(String) : []).filter((role): role is UserRole =>
    (USER_ROLES as readonly string[]).includes(role)
  );
  return {
    id: Number(r.id),
    full_name: String(r.full_name ?? ""),
    company_name: String(r.company_name ?? ""),
    email: String(r.email ?? ""),
    phone: String(r.phone ?? ""),
    avatar_url: String(r.avatar_url ?? ""),
    roles,
    active_role: String(r.role) as UserRole,
    is_active: Boolean(r.is_active),
    suspended_at: iso(r.suspended_at),
    suspend_reason: r.suspend_reason == null ? null : String(r.suspend_reason),
    szp_linked: Boolean(r.szp_subject_id),
    created_at: iso(r.created_at)!,
    stats: {
      sales: Number(r.sales ?? 0),
      purchases: Number(r.purchases ?? 0),
      deliveries: Number(r.deliveries ?? 0),
      storages: Number(r.storages ?? 0),
      listings: Number(r.listings ?? 0),
      zones: Number(r.zones ?? 0),
      rating: r.rating_avg == null ? null : Number(r.rating_avg),
      ratings: Number(r.rating_count ?? 0),
    },
    driver_approval: roles.includes("driver")
      ? {
          // A driver without a decision yet waits for the System Admin.
          status: r.driver_status === "approved" || r.driver_status === "rejected" ? r.driver_status : "pending",
          note: r.driver_note == null ? null : String(r.driver_note),
          reviewed_at: iso(r.driver_reviewed_at),
        }
      : null,
  };
}

export async function listUsersForAdmin(filter: {
  q?: string;
  role?: UserRole;
  /** "waiting": drivers the System Admin has not approved or rejected yet. */
  status?: "active" | "suspended" | "waiting";
  page?: number;
  pageSize?: number;
}): Promise<AdminUserList> {
  const pageSize = Math.min(Math.max(Math.trunc(filter.pageSize ?? 25), 1), 100);
  const page = Math.max(Math.trunc(filter.page ?? 1), 1);
  const params: unknown[] = [];
  const where: string[] = [];
  const q = filter.q?.trim() ?? "";
  if (q) {
    params.push(likeTerm(q));
    const text = `$${params.length}`;
    const parts = [
      `LOWER(u.full_name) LIKE ${text}`,
      `LOWER(u.email) LIKE ${text}`,
      `LOWER(u.company_name) LIKE ${text}`,
      `LOWER(u.phone) LIKE ${text}`,
    ];
    const id = /^#?(\d{1,9})$/.exec(q);
    if (id) {
      params.push(Number(id[1]));
      parts.push(`u.id = $${params.length}`);
    }
    where.push(`(${parts.join(" OR ")})`);
  }
  if (filter.status === "waiting") where.push(driverWaitingSql("u"));
  else if (filter.status) where.push(filter.status === "active" ? "u.is_active" : "NOT u.is_active");
  const base = where.length ? where.join(" AND ") : "TRUE";

  const counts = await pool.query(
    `SELECT ur.role, COUNT(*)::int AS n
     FROM users u JOIN user_roles ur ON ur.user_id = u.id
     WHERE ${base}
     GROUP BY ur.role`,
    params
  );
  const all = await pool.query(`SELECT COUNT(*)::int AS n FROM users u WHERE ${base}`, params);
  const role_counts = { all: Number(all.rows[0]?.n ?? 0) } as Record<"all" | UserRole, number>;
  for (const role of USER_ROLES) role_counts[role] = 0;
  for (const row of counts.rows) role_counts[String(row.role) as UserRole] = Number(row.n);

  const pageParams = [...params];
  let roleSql = "";
  if (filter.role) {
    pageParams.push(filter.role);
    roleSql = ` AND EXISTS (SELECT 1 FROM user_roles x WHERE x.user_id = u.id AND x.role = $${pageParams.length})`;
  }
  pageParams.push(pageSize, (page - 1) * pageSize);
  const rows = await pool.query(
    `${USER_SELECT}
     WHERE ${base}${roleSql}
     ORDER BY u.created_at DESC, u.id DESC
     LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
    pageParams
  );
  return {
    items: rows.rows.map(toUserSummary),
    total: filter.role ? role_counts[filter.role] : role_counts.all,
    page,
    page_size: pageSize,
    role_counts,
  };
}

export interface AdminDriverJob {
  order_id: number;
  segment_id: number;
  segment_index: number;
  segment_count: number;
  title: string;
  seller_name: string;
  buyer_name: string;
  leg_status: string;
  order_status: string;
  amount: number;
  currency: string;
  date: string;
}

export interface AdminDriverTab {
  company: { name: string; is_owner: boolean; members: { id: number; full_name: string; status: string }[] } | null;
  zones: {
    id: number;
    zone_name: string;
    driver_name: string;
    transport_mode: string | null;
    available: boolean;
    time_slots: string[];
    cooler_available: boolean;
    minimum_fee: number | null;
    currency: string;
    cells: number;
    pitstop_name: string | null;
  }[];
  stats: { delivered: number; upcoming: number; declined: number; earned: number; currency: string };
  jobs: AdminDriverJob[];
  ratings: AdminRatings;
}

/** Ratings the buyer and seller gave after delivery, newest first. */
export interface AdminRatings {
  summary: RatingSummary;
  items: RatingEntry[];
}

export interface AdminSellerTab {
  settings: {
    company_name: string;
    phone: string;
    pickup_address: string;
    szp_linked: boolean;
    selling_since: string | null;
  };
  stats: { orders: number; open: number; delivered: number; cancelled: number; paid_total: number; currency: string };
  listings: {
    id: number;
    name: string;
    /** The listing's cover photo, when it has one. */
    image_url: string | null;
    category: string;
    status: string;
    price: number | null;
    unit: string;
    currency: string;
    stock_qty: number;
    published_at: string | null;
    removed: boolean;
    orders: number;
  }[];
  orders: AdminOrderRow[];
}

export interface AdminBuyerTab {
  stats: { orders: number; open: number; delivered: number; cancelled: number; spent: number; currency: string };
  orders: AdminOrderRow[];
}

export interface AdminPitstopTab {
  storages: PitStopStorage[];
  stats: { stored_now: number; released: number; fees: number; problems: number; currency: string };
  ratings: AdminRatings;
}

export interface AdminUserDetail {
  user: AdminUserSummary & { address: string; trustworthiness: number; roles_chosen: boolean; updated_at: string };
  driver: AdminDriverTab | null;
  seller: AdminSellerTab | null;
  buyer: AdminBuyerTab | null;
  pitstop: AdminPitstopTab | null;
  /** What is still running for this account (shown before suspending it). */
  open_work: { orders: number; segments: number; packages: number };
  log: AuditEntry[];
}

async function orderStats(column: "sender_user_id" | "receiver_user_id", userId: number) {
  const result = await pool.query(
    `SELECT COUNT(*)::int AS orders,
            COUNT(*) FILTER (WHERE tracking_status IN (${sqlList([...ACTIVE_ORDER, ...ON_THE_ROAD])}))::int AS open,
            COUNT(*) FILTER (WHERE tracking_status = 'DELIVERED')::int AS delivered,
            COUNT(*) FILTER (WHERE tracking_status IN (${sqlList(CLOSED)}))::int AS cancelled,
            COALESCE(SUM(goods_total) FILTER (WHERE payment_status = 'paid'), 0) AS paid,
            MIN(currency) AS currency
     FROM orders WHERE ${column} = $1 AND deleted_at IS NULL`,
    [userId]
  );
  const r = result.rows[0] ?? {};
  return {
    orders: Number(r.orders ?? 0),
    open: Number(r.open ?? 0),
    delivered: Number(r.delivered ?? 0),
    cancelled: Number(r.cancelled ?? 0),
    paid: round2(Number(r.paid ?? 0)),
    currency: String(r.currency ?? "USD"),
  };
}

async function ratingsTab(userId: number, type: RatingTargetType): Promise<AdminRatings> {
  const [summary, items] = await Promise.all([ratingSummary(userId, type), ratingsFor(userId, type, 50)]);
  return { summary, items };
}

async function driverTab(userId: number): Promise<AdminDriverTab> {
  const [owned, membership, zones, jobs, declines, ratings] = await Promise.all([
    pool.query(
      `SELECT m.driver_user_id AS id, u.full_name, m.status
       FROM driver_company_members m JOIN users u ON u.id = m.driver_user_id
       WHERE m.company_user_id = $1 ORDER BY u.full_name`,
      [userId]
    ),
    pool.query(
      `SELECT COALESCE(NULLIF(c.company_name, ''), c.full_name) AS name
       FROM driver_company_members m JOIN users c ON c.id = m.company_user_id
       WHERE m.driver_user_id = $1 AND m.status = 'active' LIMIT 1`,
      [userId]
    ),
    pool.query(
      `SELECT z.id, z.zone_name, z.driver_name, z.transport_mode, z.available, z.time_slots, z.cooler_available,
              z.minimum_fee, z.currency, s.name AS pitstop_name,
              CASE WHEN jsonb_typeof(z.h3_cells) = 'array' THEN jsonb_array_length(z.h3_cells) ELSE 0 END AS cells
       FROM driver_zones z LEFT JOIN pitstop_storages s ON s.id = z.pitstop_storage_id
       WHERE z.owner_user_id = $1
       ORDER BY z.created_at DESC`,
      [userId]
    ),
    pool.query(
      `SELECT sc.id AS segment_id, sc.segment_index, sc.final_cost, sc.booking_fee, sc.cost_status, c.leg_status,
              o.id AS order_id, o.tracking_status, o.currency,
              COALESCE(o.received_at, o.route_schedule_at, o.created_at) AS at,
              COALESCE(p.name, NULLIF(o.package_description, ''), 'Order #' || o.id) AS title,
              su.full_name AS seller_name, bu.full_name AS buyer_name,
              (SELECT COUNT(*)::int FROM route_segment_costs x WHERE x.route_id = sc.route_id) AS segment_count
       FROM segment_confirmations c
       JOIN route_segment_costs sc ON sc.id = c.segment_id
       JOIN order_routes r ON r.id = sc.route_id
       JOIN route_selections rs ON rs.selected_route_id = r.id AND rs.status = 'confirmed'
       JOIN orders o ON o.id = r.order_id
       LEFT JOIN products p ON p.id = o.product_id
       JOIN users su ON su.id = o.sender_user_id
       JOIN users bu ON bu.id = o.receiver_user_id
       WHERE c.status = 'accepted' AND sc.transporter_id = $1
       ORDER BY at DESC, sc.id DESC`,
      [userId]
    ),
    pool.query(`SELECT COUNT(*)::int AS n FROM order_driver_declines WHERE driver_id = $1`, [userId]),
    ratingsTab(userId, "driver"),
  ]);

  const company: AdminDriverTab["company"] =
    owned.rows.length > 0
      ? {
          name: "",
          is_owner: true,
          members: owned.rows.map((m) => ({ id: Number(m.id), full_name: String(m.full_name), status: String(m.status) })),
        }
      : membership.rows[0]
        ? { name: String(membership.rows[0].name), is_owner: false, members: [] }
        : null;

  const allJobs: AdminDriverJob[] = jobs.rows.map((r) => {
    const fee = String(r.cost_status) === "calculated" ? Number(r.booking_fee ?? 0) : 0;
    return {
      order_id: Number(r.order_id),
      segment_id: Number(r.segment_id),
      segment_index: Number(r.segment_index),
      segment_count: Number(r.segment_count ?? 1),
      title: String(r.title),
      seller_name: String(r.seller_name ?? ""),
      buyer_name: String(r.buyer_name ?? ""),
      leg_status: String(r.leg_status ?? "not_started"),
      order_status: String(r.tracking_status ?? ""),
      amount: round2(Number(r.final_cost ?? 0) - fee),
      currency: String(r.currency ?? "USD"),
      date: iso(r.at)!,
    };
  });
  const delivered = allJobs.filter((j) => j.order_status === "DELIVERED");
  return {
    company,
    zones: zones.rows.map((z) => ({
      id: Number(z.id),
      zone_name: String(z.zone_name ?? ""),
      driver_name: String(z.driver_name ?? ""),
      transport_mode: z.transport_mode == null ? null : String(z.transport_mode),
      available: Boolean(z.available),
      time_slots: Array.isArray(z.time_slots) ? z.time_slots.map(String) : [],
      cooler_available: Boolean(z.cooler_available),
      minimum_fee: num(z.minimum_fee),
      currency: String(z.currency ?? "USD"),
      cells: Number(z.cells ?? 0),
      pitstop_name: z.pitstop_name == null ? null : String(z.pitstop_name),
    })),
    stats: {
      delivered: delivered.length,
      upcoming: allJobs.filter((j) => !CLOSED.includes(j.order_status) && j.order_status !== "DELIVERED").length,
      declined: Number(declines.rows[0]?.n ?? 0),
      earned: round2(delivered.reduce((sum, j) => sum + j.amount, 0)),
      currency: allJobs[0]?.currency ?? "USD",
    },
    jobs: allJobs.slice(0, 50),
    ratings,
  };
}

async function sellerTab(user: AdminUserSummary & { address: string }): Promise<AdminSellerTab> {
  const [stats, listings, orders] = await Promise.all([
    orderStats("sender_user_id", user.id),
    pool.query(
      `SELECT p.id, p.name, p.category, p.status, p.price, p.unit, p.currency, p.stock_qty, p.published_at, p.removed_at,
              p.created_at, p.pickup_address,
              (SELECT pi.id FROM product_images pi WHERE pi.product_id = p.id ORDER BY pi.position, pi.id LIMIT 1) AS cover_image_id,
              (SELECT COUNT(*)::int FROM orders o WHERE o.product_id = p.id AND o.deleted_at IS NULL) AS orders
       FROM products p WHERE p.seller_user_id = $1
       ORDER BY p.removed_at IS NOT NULL, p.created_at DESC
       LIMIT 100`,
      [user.id]
    ),
    ordersWhere(`o.sender_user_id = $1`, [user.id]),
  ]);
  const firstListing = listings.rows.reduce<Date | null>((min, r) => {
    const at = new Date(r.created_at);
    return !min || at < min ? at : min;
  }, null);
  return {
    settings: {
      company_name: user.company_name,
      phone: user.phone,
      pickup_address:
        user.address ||
        String(listings.rows.find((r) => r.removed_at == null && r.pickup_address)?.pickup_address ?? ""),
      szp_linked: user.szp_linked,
      selling_since: firstListing ? firstListing.toISOString() : null,
    },
    stats: {
      orders: stats.orders,
      open: stats.open,
      delivered: stats.delivered,
      cancelled: stats.cancelled,
      paid_total: stats.paid,
      currency: stats.currency,
    },
    listings: listings.rows.map((p) => ({
      id: Number(p.id),
      name: String(p.name ?? ""),
      image_url: p.cover_image_id != null ? productImageUrl(Number(p.id), Number(p.cover_image_id)) : null,
      category: String(p.category ?? "miscellaneous"),
      status: String(p.status),
      price: num(p.price),
      unit: String(p.unit ?? "each"),
      currency: String(p.currency ?? "USD"),
      stock_qty: Number(p.stock_qty ?? 0),
      published_at: iso(p.published_at),
      removed: p.removed_at != null,
      orders: Number(p.orders ?? 0),
    })),
    orders,
  };
}

async function buyerTab(userId: number): Promise<AdminBuyerTab> {
  const [stats, orders] = await Promise.all([
    orderStats("receiver_user_id", userId),
    ordersWhere(`o.receiver_user_id = $1`, [userId]),
  ]);
  return {
    stats: {
      orders: stats.orders,
      open: stats.open,
      delivered: stats.delivered,
      cancelled: stats.cancelled,
      spent: stats.paid,
      currency: stats.currency,
    },
    orders,
  };
}

async function pitstopTab(userId: number): Promise<AdminPitstopTab> {
  const [storages, bookings, ratings] = await Promise.all([
    listMyStorages(userId),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE b.status IN ('dropped_off', 'stored'))::int AS stored_now,
              COUNT(*) FILTER (WHERE b.status = 'released')::int AS released,
              COALESCE(SUM(b.fee) FILTER (WHERE b.status = 'released'), 0) AS fees,
              COUNT(*) FILTER (WHERE b.problem IS NOT NULL
                                 AND b.status NOT IN ('released', 'cancelled', 'not_needed'))::int AS problems,
              MIN(o.currency) AS currency
       FROM pitstop_bookings b
       JOIN pitstop_storages s ON s.id = b.storage_id
       JOIN orders o ON o.id = b.order_id
       WHERE s.owner_user_id = $1`,
      [userId]
    ),
    ratingsTab(userId, "pitstop"),
  ]);
  const r = bookings.rows[0] ?? {};
  return {
    storages,
    stats: {
      stored_now: Number(r.stored_now ?? 0),
      released: Number(r.released ?? 0),
      fees: round2(Number(r.fees ?? 0)),
      problems: Number(r.problems ?? 0),
      currency: String(r.currency ?? "USD"),
    },
    ratings,
  };
}

async function openWork(userId: number): Promise<AdminUserDetail["open_work"]> {
  const running = sqlList([...ACTIVE_ORDER, ...ON_THE_ROAD]);
  const result = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM orders o
         WHERE (o.sender_user_id = $1 OR o.receiver_user_id = $1)
           AND o.deleted_at IS NULL AND o.tracking_status IN (${running})) AS orders,
       (SELECT COUNT(*)::int
          FROM segment_confirmations c
          JOIN route_segment_costs sc ON sc.id = c.segment_id
          JOIN order_routes r ON r.id = sc.route_id
          JOIN route_selections rs ON rs.selected_route_id = r.id AND rs.status <> 'rejected'
          JOIN orders o ON o.id = r.order_id
         WHERE sc.transporter_id = $1 AND c.status IN ('pending', 'accepted')
           AND o.tracking_status IN (${running})) AS segments,
       (SELECT COUNT(*)::int
          FROM pitstop_bookings b JOIN pitstop_storages s ON s.id = b.storage_id
         WHERE s.owner_user_id = $1 AND b.status IN ('reserved', 'dropped_off', 'stored')) AS packages`,
    [userId]
  );
  const r = result.rows[0] ?? {};
  return { orders: Number(r.orders ?? 0), segments: Number(r.segments ?? 0), packages: Number(r.packages ?? 0) };
}

export async function getAdminUserDetail(userId: number): Promise<AdminUserDetail> {
  const result = await pool.query(`${USER_SELECT} WHERE u.id = $1`, [userId]);
  const row = result.rows[0];
  if (!row) throw new AdminError("Account not found", 404);
  const user = {
    ...toUserSummary(row),
    address: String(row.address ?? ""),
    trustworthiness: Number(row.trustworthiness ?? 0),
    roles_chosen: Boolean(row.roles_chosen),
    updated_at: iso(row.updated_at)!,
  };
  const has = (role: UserRole) => user.roles.includes(role);
  const [driver, seller, buyer, pitstop, work, log] = await Promise.all([
    has("driver") ? driverTab(userId) : null,
    has("sender") ? sellerTab(user) : null,
    has("receiver") ? buyerTab(userId) : null,
    has("pitstop") ? pitstopTab(userId) : null,
    openWork(userId),
    listAuditEntries({ targetType: "user", targetId: userId, limit: 30 }),
  ]);
  if (driver?.company?.is_owner) driver.company.name = user.company_name || user.full_name;
  return { user, driver, seller, buyer, pitstop, open_work: work, log };
}

/** Suspend an account (it can no longer sign in or act) or make it active again. */
export async function setUserActive(
  userId: number,
  adminId: number,
  active: boolean,
  reason?: string | null
): Promise<AdminUserDetail> {
  if (userId === adminId && !active) throw new AdminError("You cannot suspend your own account", 409);
  const found = await pool.query(
    `SELECT u.id, u.full_name, u.is_active,
            EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role = 'admin') AS is_admin
     FROM users u WHERE u.id = $1`,
    [userId]
  );
  const user = found.rows[0];
  if (!user) throw new AdminError("Account not found", 404);
  if (Boolean(user.is_active) === active) {
    throw new AdminError(active ? "This account is already active" : "This account is already suspended", 409);
  }
  const why = (reason ?? "").trim().slice(0, 500);
  if (!active && why.length < 3) throw new AdminError("Say why the account is suspended", 400);
  if (!active && user.is_admin) {
    const others = await pool.query(
      `SELECT COUNT(*)::int AS n FROM users u
       WHERE u.id <> $1 AND u.is_active
         AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role = 'admin')`,
      [userId]
    );
    if (Number(others.rows[0]?.n ?? 0) === 0) {
      throw new AdminError("This is the only active System Admin account", 409);
    }
  }
  const work = active ? null : await openWork(userId);
  await pool.query(
    `UPDATE users
     SET is_active = $2,
         suspended_at = CASE WHEN $2 THEN NULL ELSE NOW() END,
         suspend_reason = CASE WHEN $2 THEN NULL ELSE $3 END,
         updated_at = NOW()
     WHERE id = $1`,
    [userId, active, why || null]
  );
  await logAdminAction({
    adminId,
    targetType: "user",
    targetId: userId,
    action: active ? "user.reactivate" : "user.suspend",
    summary: active ? `Made ${user.full_name}'s account active again` : `Suspended ${user.full_name}'s account: ${why}`,
    details: active ? {} : { reason: why, open_work: work },
  });
  if (active) {
    await notifyUsers({
      user_ids: [userId],
      type: "general",
      title: "Your MDTMS account is active again",
      body: "The System Admin lifted the suspension. You can sign in and work as before.",
      link: "/dashboard",
    });
  }
  return getAdminUserDetail(userId);
}

// ---------------------------------------------------------------------------
// Orders: change, delete, restore
// ---------------------------------------------------------------------------

export interface AdminOrderPatch {
  delivery_date?: string;
  delivery_slot?: TimeSlot;
  quantity?: number;
  receiver_phone?: string;
  notes?: string;
  reason?: string;
}

interface Change {
  field: string;
  label: string;
  from: string;
  to: string;
}

const NONE = "none";

/** "time slot from Noon to Evening", "notes set to “Ring twice”", "buyer phone removed". */
function changeText(c: Change): string {
  const label = c.label.toLowerCase();
  const quote = (v: string) => (c.field === "notes" ? `“${v}”` : v);
  if (c.from === NONE) return `${label} set to ${quote(c.to)}`;
  if (c.to === NONE) return `${label} removed`;
  return `${label} from ${quote(c.from)} to ${quote(c.to)}`;
}

/** The same change, for the people on the order. */
function changeLine(c: Change): string {
  const quote = (v: string) => (c.field === "notes" ? `“${v}”` : v);
  if (c.from === NONE) return `${c.label}: ${quote(c.to)}.`;
  if (c.to === NONE) return `${c.label} removed.`;
  return `${c.label}: ${quote(c.to)} (was ${quote(c.from)}).`;
}

async function loadOrderForAdmin(orderId: number, adminId: number): Promise<OrderResponse> {
  const order = await getOrderById(orderId, { userId: adminId, role: "admin" });
  if (!order) throw new AdminError("Order not found", 404);
  return order;
}

/** Drivers on the route the seller chose (waiting for answers or confirmed). */
async function selectedRouteDrivers(orderId: number): Promise<number[]> {
  const result = await pool.query(
    `SELECT DISTINCT sc.transporter_id
     FROM route_selections rs
     JOIN route_segment_costs sc ON sc.route_id = rs.selected_route_id
     WHERE rs.order_id = $1 AND rs.status <> 'rejected' AND sc.transporter_id IS NOT NULL`,
    [orderId]
  );
  return result.rows.map((r) => Number(r.transporter_id));
}

export async function updateOrderAsAdmin(orderId: number, adminId: number, patch: AdminOrderPatch): Promise<OrderResponse> {
  const order = await loadOrderForAdmin(orderId, adminId);
  if (order.deleted_at) throw new AdminError("This order is deleted. Restore it first.", 409);
  if ([...CLOSED, "DELIVERED"].includes(order.tracking_status)) {
    throw new AdminError("This order is closed, so it can no longer change.", 409);
  }
  const pickup = order.shipping_method === "pickup";
  const changes: Change[] = [];
  const sets: string[] = [];
  const params: unknown[] = [orderId];
  const set = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };

  // Delivery day and time slot.
  const nextDate = patch.delivery_date ?? order.delivery_date;
  const nextSlot = (patch.delivery_slot ?? order.delivery_slot ?? "anytime") as TimeSlot;
  const dayChanged = patch.delivery_date !== undefined && patch.delivery_date !== order.delivery_date;
  const slotChanged = patch.delivery_slot !== undefined && patch.delivery_slot !== order.delivery_slot;
  if (dayChanged || slotChanged) {
    if (!pickup && ON_THE_ROAD.includes(order.tracking_status)) {
      throw new AdminError("The goods are on the road, so the delivery day can no longer change.", 409);
    }
    if (!nextDate || !/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) throw new AdminError("Choose a delivery day", 422);
    if (nextDate < localToday()) throw new AdminError("Choose today or a later day", 422);
    if (!TIME_SLOTS.includes(nextSlot)) throw new AdminError("Choose a time slot", 422);
    set("delivery_date", nextDate);
    set("delivery_slot", nextSlot);
    if (!pickup) set("route_schedule_at", await scheduleForDelivery(nextDate, nextSlot));
    if (dayChanged) {
      changes.push({ field: "delivery_date", label: "Delivery day", from: dayText(order.delivery_date), to: dayText(nextDate) });
    }
    if (slotChanged) {
      const name = (slot: string | null) => (slot ? SLOT_NAMES[slot as TimeSlot] ?? slot : "none");
      changes.push({ field: "delivery_slot", label: "Time slot", from: name(order.delivery_slot), to: name(nextSlot) });
    }
  }

  // Contact phone and notes for the drivers.
  if (patch.receiver_phone !== undefined && patch.receiver_phone.trim() !== order.receiver_phone) {
    const phone = patch.receiver_phone.trim();
    set("receiver_phone", phone);
    changes.push({ field: "receiver_phone", label: "Buyer phone", from: order.receiver_phone || NONE, to: phone || NONE });
  }
  if (patch.notes !== undefined && patch.notes.trim() !== (order.notes ?? "")) {
    const notes = patch.notes.trim();
    set("notes", notes);
    changes.push({ field: "notes", label: "Notes", from: order.notes || NONE, to: notes || NONE });
  }

  // Quantity: the goods total, the stock held and the parcels follow it.
  let routesCleared = false;
  let stockDelta = 0;
  const product = order.product;
  if (patch.quantity !== undefined && product && patch.quantity !== product.quantity) {
    const qty = patch.quantity;
    if (!(qty > 0) || qty > 100_000) throw new AdminError("Enter a quantity above 0", 422);
    if (WHOLE_UNITS.has(product.unit) && !Number.isInteger(qty)) {
      throw new AdminError(`Use a whole number of ${quantityText(2, product.unit).split(" ")[1]}`, 422);
    }
    if (order.payment_status !== "unpaid") {
      throw new AdminError(
        order.card_payment
          ? "The buyer paid the old amount by card. Cancel the order, so the money goes back, and let the buyer order again."
          : "The payment is recorded for the old amount. Record a refund or set it to unpaid first.",
        409
      );
    }
    const early = pickup ? order.tracking_status !== "DELIVERED" : BEFORE_ROUTE.has(order.tracking_status);
    if (!early) throw new AdminError("The goods are packed for the road, so the quantity can no longer change.", 409);
    if (product.product_id == null) {
      throw new AdminError("The listing was removed, so the parcel size cannot be worked out again.", 409);
    }
    const listing = await pool.query(
      `SELECT unit, unit_length_in, unit_width_in, unit_height_in, unit_weight_lbs,
              box_length_in, box_width_in, box_height_in, box_capacity
       FROM products WHERE id = $1`,
      [product.product_id]
    );
    const row = listing.rows[0];
    if (!row) throw new AdminError("The listing was removed, so the parcel size cannot be worked out again.", 409);
    const size = (v: unknown) => (v == null ? null : Number(v));
    const packaging: ListingPackaging = {
      unit: row.unit,
      unit_length_in: size(row.unit_length_in),
      unit_width_in: size(row.unit_width_in),
      unit_height_in: size(row.unit_height_in),
      unit_weight_lbs: size(row.unit_weight_lbs),
      box_length_in: size(row.box_length_in),
      box_width_in: size(row.box_width_in),
      box_height_in: size(row.box_height_in),
      box_capacity: size(row.box_capacity),
    };
    const tooBig = pickup ? null : tooBigForDelivery(packaging, qty);
    if (tooBig) throw new AdminError(tooBig, 422);
    if (!pickup) {
      const lock = await getOrderRouteLockInfo(orderId);
      if (lock.locked) {
        throw new AdminError(
          "Drivers are confirming a route for this order. Change the quantity before the seller picks a route, or cancel the order.",
          409
        );
      }
    }
    const packages = packagesForListing(packaging, qty);
    const totals = rollupOrderTotalsFromPackages(packages);
    set("product_qty", qty);
    set("goods_total", round2((product.unit_price ?? 0) * qty));
    set("package_description", `${product.name} × ${qty} ${product.unit}`);
    set("packages", JSON.stringify(packages));
    set("package_type", packages[0].package_type);
    set("package_factor", totalPackageFactorForEntries(packages));
    // Listing orders keep both weight columns in lb, as when they are placed.
    set("weight_lbs", totals.weight_lbs);
    set("weight_kg", totals.weight_lbs);
    set("package_length", totals.package_length);
    set("package_width", totals.package_width);
    set("package_height", totals.package_height);
    set("dimensions", totals.dimensions);
    if (order.stock_held) stockDelta = qty - product.quantity;
    changes.push({
      field: "quantity",
      label: "Quantity",
      from: quantityText(product.quantity, product.unit),
      to: quantityText(qty, product.unit),
    });
  } else if (patch.quantity !== undefined && !product) {
    throw new AdminError("Only orders from a listing have a quantity", 422);
  }

  if (changes.length === 0) throw new AdminError("Nothing changed", 400);

  const newCardAmount = order.card_payment && changes.some((c) => c.field === "quantity");
  const justPaid = () => new AdminError("The buyer paid the old amount by card a moment ago, so the quantity can no longer change.", 409);
  if (newCardAmount && (await closePaymentPage(orderId)) === "paid") throw justPaid();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (newCardAmount) {
      const locked = await client.query(`SELECT payment_status FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
      if (locked.rows[0]?.payment_status !== "unpaid") throw justPaid();
    }
    if (stockDelta > 0) await holdStock(client, product!.product_id!, stockDelta);
    if (stockDelta < 0) await releaseStock(client, product!.product_id!, -stockDelta);
    if (changes.some((c) => c.field === "quantity") && !pickup) {
      // The routes were costed for the old parcels: the seller searches again.
      await client.query(`DELETE FROM route_selections WHERE order_id = $1 AND status <> 'confirmed'`, [orderId]);
      const removed = await client.query(`DELETE FROM order_routes WHERE order_id = $1 RETURNING id`, [orderId]);
      routesCleared = (removed.rowCount ?? 0) > 0;
      if (routesCleared && ["ROUTES_READY", "ROUTES_IN_PROGRESS"].includes(order.tracking_status)) {
        sets.push(`tracking_status = 'CONFIRMED'`);
      }
    }
    await client.query(`UPDATE orders SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $1`, params);
    const reason = (patch.reason ?? "").trim().slice(0, 500);
    await logAdminAction(
      {
        adminId,
        targetType: "order",
        targetId: orderId,
        action: "order.update",
        summary: `Changed ${changes.map(changeText).join("; ")}`,
        details: { changes, reason: reason || null, routes_cleared: routesCleared },
      },
      client
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (err instanceof Error && "status" in err && Number((err as { status: unknown }).status) === 409) {
      throw new AdminError(err.message, 409);
    }
    throw err;
  } finally {
    client.release();
  }

  const lines = changes.map(changeLine);
  const driverRelevant = changes.some((c) => c.field !== "quantity");
  await notifyOrderAudience({
    order_id: orderId,
    type: "general",
    title: `Order #${orderId} was changed by the System Admin`,
    body: `${lines.join(" ")}${routesCleared ? " The routes found so far no longer fit: find routes again." : ""}`,
    seller_id: order.sender_user_id,
    buyer_id: order.receiver_user_id,
    driver_ids: driverRelevant ? await selectedRouteDrivers(orderId) : [],
    exclude_user_id: adminId,
  });
  // The buyer gets the new amount to pay.
  if (newCardAmount) await askBuyerToPay(orderId).catch((err) => console.error("[payments] buyer not asked to pay:", err));
  return loadOrderForAdmin(orderId, adminId);
}

export async function deleteOrderAsAdmin(orderId: number, adminId: number, reason: string): Promise<OrderResponse> {
  const order = await loadOrderForAdmin(orderId, adminId);
  if (order.deleted_at) throw new AdminError("This order is already deleted", 409);
  if (order.tracking_status === "DELIVERED") {
    throw new AdminError("A delivered order stays in the records, so it cannot be deleted.", 409);
  }
  if (order.payment_status === "paid") {
    throw new AdminError(
      !order.card_payment
        ? "The payment is recorded as paid. Record the refund first, then delete the order."
        : order.tracking_status === "CANCELLED"
          ? "The buyer paid by card and did not get everything back, so this order stays in the records."
          : "This order is paid by card. Cancel it first: the money then goes back to the buyer's card.",
      409
    );
  }
  const why = reason.trim().slice(0, 500);
  if (why.length < 3) throw new AdminError("Say why the order is deleted", 400);

  const wasOpen = !CLOSED.includes(order.tracking_status);
  if (wasOpen) {
    const admin: OrderContext = { userId: adminId, role: "admin" };
    await cancelOrder(orderId, admin, `Removed by the System Admin: ${why}`);
  }
  await pool.query(
    `UPDATE orders SET deleted_at = NOW(), deleted_by = $2, delete_reason = $3, updated_at = NOW() WHERE id = $1`,
    [orderId, adminId, why]
  );
  await logAdminAction({
    adminId,
    targetType: "order",
    targetId: orderId,
    action: "order.delete",
    summary: wasOpen ? `Cancelled and deleted the order: ${why}` : `Deleted the order: ${why}`,
    details: { reason: why, status_before: order.tracking_status },
  });
  return loadOrderForAdmin(orderId, adminId);
}

export async function restoreOrderAsAdmin(orderId: number, adminId: number): Promise<OrderResponse> {
  const order = await loadOrderForAdmin(orderId, adminId);
  if (!order.deleted_at) throw new AdminError("This order is not deleted", 409);
  await pool.query(
    `UPDATE orders SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL, updated_at = NOW() WHERE id = $1`,
    [orderId]
  );
  await logAdminAction({
    adminId,
    targetType: "order",
    targetId: orderId,
    action: "order.restore",
    summary: `Restored the order. It stays ${order.tracking_status === "REJECTED" ? "turned down" : "cancelled"}.`,
    details: { deleted_at: order.deleted_at, reason: order.delete_reason },
  });
  return loadOrderForAdmin(orderId, adminId);
}

export async function orderAdminLog(orderId: number): Promise<AuditEntry[]> {
  return listAuditEntries({ targetType: "order", targetId: orderId, limit: 100 });
}
