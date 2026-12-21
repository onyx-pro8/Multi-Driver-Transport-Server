import { pool } from "../database";
import type { UserRole } from "../models/userRole.model";
import { listAuditEntries, type AuditEntry } from "./adminAudit.service";
import { countWaitingDrivers, driverApprovalStatus } from "./driverApproval.service";
import { listDriverInbox } from "./driverInbox.service";
import { getEarnings } from "./earnings.service";
import type { OrderContext } from "./order.service";
import { providerStorageSummary } from "./pitstop.service";
import { listProviderBookings, type PitstopBooking } from "./pitstopBooking.service";
import { productImageUrl } from "./product.service";
import { ratingSummary } from "./rating.service";

/**
 * One dashboard per role (Draft WP2): the figures that matter, what needs the
 * person now, and their latest orders, jobs or packages.
 */

export interface DashTile {
  key: string;
  label: string;
  value: number | null;
  format: "count" | "money" | "rating";
  hint: string;
  href: string | null;
}

export interface DashTask {
  key: string;
  title: string;
  detail: string;
  count: number;
  href: string;
  tone: "action" | "info" | "warning";
}

export interface DashOrderRow {
  order_id: number;
  title: string;
  /** The listing's cover photo, when it has one. */
  image_url: string | null;
  /** The listing's category, for a stock photo when there is no cover. */
  category: string | null;
  /** The other person on the order: the buyer for a seller, the seller for a buyer. */
  who: string;
  tracking_status: string;
  shipping_method: string;
  amount: number | null;
  date: string;
  href: string;
}

export interface DashPipelineStep {
  key: string;
  label: string;
  count: number;
  href: string;
}

export interface DashboardOverview {
  role: UserRole;
  currency: string;
  tiles: DashTile[];
  tasks: DashTask[];
  recent: DashOrderRow[];
  packages: PitstopBooking[];
  pipeline: DashPipelineStep[];
  changes: AuditEntry[];
}

const SCHEDULED = `('CONFIRMED', 'ROUTES_IN_PROGRESS', 'ROUTES_READY')`;
const ON_THE_WAY = `('PICKUP_AVAILABLE', 'PICKED_UP', 'IN_TRANSIT', 'PAYMENT_DELIVERED')`;
const HAS_ROUTE = `EXISTS (SELECT 1 FROM route_selections rs WHERE rs.order_id = o.id AND rs.status = 'confirmed')`;
const THIS_MONTH = `date_trunc('month', NOW())`;

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The first figure of this month's earnings report for the viewer. */
async function earnedThisMonth(ctx: OrderContext): Promise<{ amount: number; currency: string }> {
  const now = new Date();
  try {
    const report = await getEarnings(ctx, { from: ymd(new Date(now.getFullYear(), now.getMonth(), 1)), to: ymd(now), group: "day" });
    return { amount: report.totals[0]?.amount ?? 0, currency: report.currency };
  } catch {
    return { amount: 0, currency: "USD" };
  }
}

/** Delivered orders from the last 30 days where this seller or buyer has someone left to rate. */
async function unratedDeliveries(column: "sender_user_id" | "receiver_user_id", userId: number): Promise<number[]> {
  const result = await pool.query(
    `SELECT o.id FROM orders o
     WHERE o.${column} = $1 AND o.deleted_at IS NULL AND o.tracking_status = 'DELIVERED' AND o.shipping_method <> 'pickup'
       AND COALESCE(o.received_at, o.updated_at) > NOW() - INTERVAL '30 days'
       AND (
         EXISTS (
           SELECT 1 FROM route_selections rs
           JOIN route_segment_costs sc ON sc.route_id = rs.selected_route_id
           JOIN segment_confirmations c ON c.segment_id = sc.id AND c.status = 'accepted'
           WHERE rs.order_id = o.id AND rs.status = 'confirmed' AND sc.transporter_id <> $1
             AND NOT EXISTS (SELECT 1 FROM ratings r WHERE r.order_id = o.id AND r.rater_user_id = $1
                               AND r.target_type = 'driver' AND r.target_user_id = sc.transporter_id))
         OR EXISTS (
           SELECT 1 FROM pitstop_bookings b JOIN pitstop_storages s ON s.id = b.storage_id
           WHERE b.order_id = o.id AND b.status IN ('dropped_off', 'stored', 'released') AND s.owner_user_id <> $1
             AND NOT EXISTS (SELECT 1 FROM ratings r WHERE r.order_id = o.id AND r.rater_user_id = $1
                               AND r.target_type = 'pitstop' AND r.storage_id = b.storage_id))
       )
     ORDER BY COALESCE(o.received_at, o.updated_at) DESC`,
    [userId]
  );
  return result.rows.map((r) => Number(r.id));
}

function task(
  key: string,
  count: number,
  title: string,
  detail: string,
  href: string,
  tone: DashTask["tone"] = "action"
): DashTask | null {
  return count > 0 ? { key, title, detail, count, href, tone } : null;
}

/** One order: open it; several: open the list. */
function oneOrMany(ids: number[], one: (id: number) => string, many: string): string {
  return ids.length === 1 ? one(ids[0]) : many;
}

async function recentOrders(column: "sender_user_id" | "receiver_user_id", userId: number, href: (id: number) => string): Promise<DashOrderRow[]> {
  const other = column === "sender_user_id" ? "o.receiver_user_id" : "o.sender_user_id";
  const result = await pool.query(
    `SELECT o.id, o.tracking_status, o.shipping_method, o.goods_total, o.created_at,
            COALESCE(p.name, NULLIF(o.package_description, ''), 'Order #' || o.id) AS title, u.full_name AS who,
            p.id AS cover_product_id, p.category AS product_category, (SELECT pi.id FROM product_images pi WHERE pi.product_id = p.id ORDER BY pi.position, pi.id LIMIT 1) AS cover_image_id
     FROM orders o LEFT JOIN products p ON p.id = o.product_id JOIN users u ON u.id = ${other}
     WHERE o.${column} = $1 AND o.deleted_at IS NULL
     ORDER BY o.created_at DESC, o.id DESC LIMIT 6`,
    [userId]
  );
  return result.rows.map((r) => ({
    order_id: Number(r.id),
    title: String(r.title),
    image_url: r.cover_image_id != null ? productImageUrl(Number(r.cover_product_id), Number(r.cover_image_id)) : null,
    category: r.product_category != null ? String(r.product_category) : null,
    who: String(r.who ?? ""),
    tracking_status: String(r.tracking_status),
    shipping_method: String(r.shipping_method ?? "mdtms"),
    amount: r.goods_total == null ? null : Number(r.goods_total),
    date: new Date(r.created_at).toISOString(),
    href: href(Number(r.id)),
  }));
}

function idsWhere(rows: Record<string, unknown>[], key: string): number[] {
  return rows.filter((r) => Boolean(r[key])).map((r) => Number(r.id));
}

async function sellerOverview(ctx: OrderContext): Promise<DashboardOverview> {
  const userId = ctx.userId;
  const [orders, monthly, unrated, listings, earned, recent] = await Promise.all([
    pool.query(
      `SELECT o.id,
              o.tracking_status = 'AWAITING_CONNECT' AS is_new,
              (o.tracking_status = 'CONFIRMED' AND o.shipping_method <> 'pickup' AND NOT ${HAS_ROUTE}
                 AND NOT EXISTS (SELECT 1 FROM order_routes r WHERE r.order_id = o.id)) AS needs_route,
              (o.tracking_status IN ('ROUTES_IN_PROGRESS', 'ROUTES_READY') AND NOT ${HAS_ROUTE}) AS choosing,
              (o.tracking_status IN ${SCHEDULED} AND ${HAS_ROUTE}) AS to_pack,
              (o.tracking_status IN ${ON_THE_WAY} OR (o.tracking_status IN ${SCHEDULED} AND ${HAS_ROUTE})) AS moving,
              (o.shipping_method = 'pickup' AND o.tracking_status IN ('CONFIRMED', 'PICKUP_AVAILABLE')) AS pickup_waiting,
              (o.tracking_status = 'DELIVERED' AND o.payment_status = 'unpaid') AS unpaid
       FROM orders o
       WHERE o.sender_user_id = $1 AND o.deleted_at IS NULL
         AND o.tracking_status NOT IN ('CANCELLED', 'REJECTED')
       ORDER BY o.created_at DESC`,
      [userId]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS delivered FROM orders o
       WHERE o.sender_user_id = $1 AND o.deleted_at IS NULL AND o.tracking_status = 'DELIVERED'
         AND COALESCE(o.received_at, o.updated_at) >= ${THIS_MONTH}`,
      [userId]
    ),
    unratedDeliveries("sender_user_id", userId),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS live,
              COUNT(*) FILTER (WHERE status = 'published' AND stock_qty <= 5)::int AS low,
              COUNT(*) FILTER (WHERE status = 'draft')::int AS drafts
       FROM products WHERE seller_user_id = $1 AND removed_at IS NULL`,
      [userId]
    ),
    earnedThisMonth(ctx),
    recentOrders("sender_user_id", userId, (id) => `/orders/${id}`),
  ]);
  const rows = orders.rows;
  const list = (key: string) => idsWhere(rows, key);
  const l = listings.rows[0] ?? {};
  const order = (id: number) => `/orders/${id}`;
  const tasks = [
    task("accept", list("is_new").length, "Accept new orders", "Buyers are waiting for your answer.", oneOrMany(list("is_new"), order, "/orders")),
    task("route", list("needs_route").length, "Find drivers", "Search for a route for accepted orders.", oneOrMany(list("needs_route"), order, "/orders")),
    task("choose", list("choosing").length, "Choose a route", "Drivers answered; pick the route to use.", oneOrMany(list("choosing"), order, "/orders")),
    task("pack", list("to_pack").length, "Get packages ready", "Every driver confirmed. Mark each one ready for pick-up.", oneOrMany(list("to_pack"), order, "/orders")),
    task("pickup", list("pickup_waiting").length, "Pick-ups to hand over", "Buyers collect these from you.", oneOrMany(list("pickup_waiting"), order, "/orders"), "info"),
    task("paid", list("unpaid").length, "Record payments", "Delivered orders not marked paid yet.", oneOrMany(list("unpaid"), order, "/earnings")),
    task("rate", unrated.length, "Rate deliveries", "Tell us how the drivers and Pit-Stops did.", oneOrMany(unrated, order, `/orders/${unrated[0]}`), "info"),
    task("stock", Number(l.low ?? 0), "Low stock", "Live listings with 5 or fewer left.", "/listings", "warning"),
  ].filter((t): t is DashTask => t !== null);

  return {
    role: "sender",
    currency: earned.currency,
    tiles: [
      { key: "new", label: "New orders", value: list("is_new").length, format: "count", hint: "Waiting for you to accept", href: "/orders" },
      { key: "moving", label: "On the way", value: list("moving").length, format: "count", hint: "Scheduled or on the road", href: "/track" },
      { key: "delivered", label: "Delivered", value: Number(monthly.rows[0]?.delivered ?? 0), format: "count", hint: "This month", href: "/orders" },
      { key: "received", label: "Received", value: earned.amount, format: "money", hint: "Payments this month", href: "/earnings" },
      { key: "listings", label: "Live listings", value: Number(l.live ?? 0), format: "count", hint: Number(l.drafts ?? 0) ? `${l.drafts} draft${Number(l.drafts) === 1 ? "" : "s"}` : "Buyers can order these", href: "/listings" },
    ],
    tasks,
    recent,
    packages: [],
    pipeline: [],
    changes: [],
  };
}

async function buyerOverview(ctx: OrderContext): Promise<DashboardOverview> {
  const userId = ctx.userId;
  const [orders, monthly, unrated, recent] = await Promise.all([
    pool.query(
      `SELECT o.id,
              o.tracking_status NOT IN ('DELIVERED', 'CANCELLED', 'REJECTED') AS running,
              o.tracking_status = 'AWAITING_CONNECT' AS waiting,
              (o.shipping_method <> 'pickup' AND (o.tracking_status IN ${ON_THE_WAY} OR (o.tracking_status IN ${SCHEDULED} AND ${HAS_ROUTE}))) AS moving,
              (o.shipping_method <> 'pickup' AND o.tracking_status IN ${ON_THE_WAY} AND o.delivery_date = CURRENT_DATE) AS today,
              (o.shipping_method = 'pickup' AND o.tracking_status IN ('CONFIRMED', 'PICKUP_AVAILABLE')) AS collect
       FROM orders o
       WHERE o.receiver_user_id = $1 AND o.deleted_at IS NULL
       ORDER BY o.created_at DESC`,
      [userId]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS delivered, COALESCE(SUM(o.goods_total + COALESCE(o.storage_fee, 0)), 0) AS spent, MIN(o.currency) AS currency
       FROM orders o
       WHERE o.receiver_user_id = $1 AND o.deleted_at IS NULL AND o.tracking_status = 'DELIVERED'
         AND COALESCE(o.received_at, o.updated_at) >= ${THIS_MONTH}`,
      [userId]
    ),
    unratedDeliveries("receiver_user_id", userId),
    recentOrders("receiver_user_id", userId, (id) => `/purchases/${id}`),
  ]);
  const rows = orders.rows;
  const list = (key: string) => idsWhere(rows, key);
  const m = monthly.rows[0] ?? {};
  const purchase = (id: number) => `/purchases/${id}`;
  const tasks = [
    task("rate", unrated.length, "Rate your deliveries", "Tell us how the drivers and Pit-Stops did.", oneOrMany(unrated, purchase, purchase(unrated[0]))),
    task("collect", list("collect").length, "Ready to collect", "Pick these up from the seller.", oneOrMany(list("collect"), purchase, "/purchases")),
    task("today", list("today").length, "Arriving today", "On the road for delivery today.", oneOrMany(list("today"), purchase, "/track"), "info"),
    task("waiting", list("waiting").length, "Waiting for the seller", "The seller has not accepted yet.", oneOrMany(list("waiting"), purchase, "/purchases"), "info"),
  ].filter((t): t is DashTask => t !== null);

  return {
    role: "receiver",
    currency: String(m.currency ?? "USD"),
    tiles: [
      { key: "running", label: "Running orders", value: list("running").length, format: "count", hint: "Not delivered yet", href: "/purchases" },
      { key: "moving", label: "On the way", value: list("moving").length, format: "count", hint: "Scheduled or on the road", href: "/track" },
      { key: "delivered", label: "Delivered", value: Number(m.delivered ?? 0), format: "count", hint: "This month", href: "/purchases" },
      { key: "spent", label: "Spent", value: Math.round(Number(m.spent ?? 0) * 100) / 100, format: "money", hint: "Goods and storage this month", href: "/purchases" },
    ],
    tasks,
    recent,
    packages: [],
    pipeline: [],
    changes: [],
  };
}

async function driverOverview(ctx: OrderContext): Promise<DashboardOverview> {
  const userId = ctx.userId;
  const [inbox, legs, zones, earned, rating, approval] = await Promise.all([
    listDriverInbox(userId).catch(() => null),
    pool.query(
      `SELECT o.id, o.tracking_status, sc.segment_index, c.leg_status,
              COALESCE(o.received_at, o.updated_at) AS at
       FROM segment_confirmations c
       JOIN route_segment_costs sc ON sc.id = c.segment_id
       JOIN route_selections rs ON rs.selected_route_id = sc.route_id AND rs.status = 'confirmed'
       JOIN orders o ON o.id = rs.order_id
       WHERE c.status = 'accepted' AND sc.transporter_id = $1 AND o.deleted_at IS NULL`,
      [userId]
    ),
    pool.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE available)::int AS open FROM driver_zones WHERE owner_user_id = $1`, [userId]),
    earnedThisMonth(ctx),
    ratingSummary(userId, "driver"),
    driverApprovalStatus(userId),
  ]);
  const rows = legs.rows;
  const open = rows.filter((r) => !["DELIVERED", "CANCELLED", "REJECTED"].includes(String(r.tracking_status)));
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const deliveredThisMonth = rows.filter(
    (r) => String(r.tracking_status) === "DELIVERED" && new Date(r.at).getTime() >= monthStart
  ).length;
  const readyFirstLeg = open
    .filter((r) => String(r.tracking_status) === "PICKUP_AVAILABLE" && Number(r.segment_index) === 0 && String(r.leg_status) === "not_started")
    .map((r) => Number(r.id));
  const requests = (inbox?.counts.cost_requests ?? 0) + (inbox?.counts.extension_requests ?? 0);
  const z = zones.rows[0] ?? {};
  const jobLink = (id: number) => `/confirmations/order/${id}/tracking`;
  const tasks = [
    approval === "rejected"
      ? task("approval", 1, "Driver account not approved", "The System Admin did not approve you as a driver, so sellers cannot choose you.", "/settings", "warning")
      : task("approval", approval === "pending" ? 1 : 0, "Waiting for System Admin approval", "Sellers can choose you once you are approved. Set up your zones meanwhile.", "/driver-zones", "info"),
    task("requests", requests, "Answer requests", "Sellers are waiting for your price or yes/no.", "/inbox"),
    task("pickup", readyFirstLeg.length, "Packages ready for pick-up", "The seller has the package ready for you.", oneOrMany(readyFirstLeg, jobLink, "/transporter/confirmations")),
    task("transfers", inbox?.counts.transfers ?? 0, "Hand-overs", "Release codes and hand-overs for your legs.", "/inbox", "info"),
    Number(z.total ?? 0) === 0
      ? task("zones", 1, "Add a zone", "Draw where you drive so sellers can find you.", "/driver-zones", "warning")
      : task("zones", Number(z.open ?? 0) === 0 ? 1 : 0, "Your zones are off", "Turn a zone on to get new requests.", "/driver-zones", "warning"),
  ].filter((t): t is DashTask => t !== null);

  return {
    role: "driver",
    currency: earned.currency,
    tiles: [
      { key: "requests", label: "Requests", value: requests, format: "count", hint: "Waiting for your answer", href: "/inbox" },
      { key: "jobs", label: "Upcoming jobs", value: open.length, format: "count", hint: "Legs you confirmed", href: "/transporter/confirmations" },
      { key: "delivered", label: "Delivered", value: deliveredThisMonth, format: "count", hint: "Legs this month", href: "/transporter/confirmations" },
      { key: "earned", label: "Earned", value: earned.amount, format: "money", hint: "This month, after fees", href: "/earnings" },
      { key: "rating", label: "Rating", value: rating.average, format: "rating", hint: rating.count ? `From ${rating.count} rating${rating.count === 1 ? "" : "s"}` : "No ratings yet", href: "/ratings" },
    ],
    tasks,
    recent: [],
    packages: [],
    pipeline: [],
    changes: [],
  };
}

async function pitstopOverview(ctx: OrderContext): Promise<DashboardOverview> {
  const userId = ctx.userId;
  const [storages, bookings, earned, rating] = await Promise.all([
    providerStorageSummary(userId),
    listProviderBookings(userId, "active"),
    earnedThisMonth(ctx),
    ratingSummary(userId, "pitstop"),
  ]);
  const s = bookings.summary;
  const held = bookings.items.filter((b) => b.status === "dropped_off" || b.status === "stored").length;
  const tasks = [
    task("checkin", s.to_check_in, "Check in packages", "A driver left a package with you.", "/pitstop/packages"),
    task("problems", s.problems, "Problems to resolve", "Packages with a reported problem.", "/pitstop/packages", "warning"),
    task("incoming", s.incoming, "Packages on the way", "Drivers will bring these.", "/pitstop/packages", "info"),
    task("drafts", storages.draft, "Finish your storage boxes", "Drafts are not shown to drivers yet.", "/pitstop", "info"),
    task("fix", storages.rejected + storages.suspended, "Boxes need attention", "Rejected or suspended by the System Admin.", "/pitstop", "warning"),
    task("approval", storages.pending, "Waiting for approval", "The System Admin is reviewing these boxes.", "/pitstop", "info"),
  ].filter((t): t is DashTask => t !== null);

  return {
    role: "pitstop",
    currency: earned.currency,
    tiles: [
      { key: "held", label: "Packages here", value: held, format: "count", hint: "Dropped off or stored", href: "/pitstop/packages" },
      { key: "incoming", label: "Expected", value: s.incoming, format: "count", hint: "Reserved for hand-overs", href: "/pitstop/packages" },
      { key: "boxes", label: "Approved boxes", value: storages.approved, format: "count", hint: storages.total ? `${storages.total} in all` : "Add your first box", href: "/pitstop" },
      { key: "earned", label: "Earned", value: earned.amount, format: "money", hint: "Storage fees this month", href: "/earnings" },
      { key: "rating", label: "Rating", value: rating.average, format: "rating", hint: rating.count ? `From ${rating.count} rating${rating.count === 1 ? "" : "s"}` : "No ratings yet", href: "/ratings" },
    ],
    tasks,
    recent: [],
    packages: bookings.items.slice(0, 6),
    pipeline: [],
    changes: [],
  };
}

async function adminOverview(ctx: OrderContext): Promise<DashboardOverview> {
  const [pipeline, users, pending, problems, lowRatings, stuck, earned, changes, waitingDrivers] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE o.tracking_status = 'AWAITING_CONNECT')::int AS new,
         COUNT(*) FILTER (WHERE o.tracking_status IN ${SCHEDULED} AND NOT ${HAS_ROUTE})::int AS planning,
         COUNT(*) FILTER (WHERE o.tracking_status IN ${SCHEDULED} AND ${HAS_ROUTE})::int AS scheduled,
         COUNT(*) FILTER (WHERE o.tracking_status IN ${ON_THE_WAY})::int AS moving,
         COUNT(*) FILTER (WHERE o.tracking_status = 'DELIVERED' AND COALESCE(o.received_at, o.updated_at) >= ${THIS_MONTH})::int AS delivered,
         COUNT(*) FILTER (WHERE o.tracking_status IN ('CANCELLED', 'REJECTED') AND o.updated_at >= ${THIS_MONTH})::int AS closed
       FROM orders o WHERE o.deleted_at IS NULL`
    ),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE is_active)::int AS active, COUNT(*) FILTER (WHERE NOT is_active)::int AS suspended,
              COUNT(*) FILTER (WHERE created_at >= ${THIS_MONTH})::int AS joined
       FROM users`
    ),
    pool.query(`SELECT COUNT(*)::int AS n FROM pitstop_storages WHERE status = 'pending'`),
    pool.query(
      `SELECT COUNT(*)::int AS n FROM pitstop_bookings
       WHERE problem IS NOT NULL AND status NOT IN ('released', 'cancelled', 'not_needed')`
    ),
    pool.query(
      `SELECT r.target_user_id, r.target_type FROM ratings r
       WHERE r.score <= 2 AND r.updated_at > NOW() - INTERVAL '30 days'
       ORDER BY r.updated_at DESC`
    ),
    pool.query(
      `SELECT o.id FROM orders o
       WHERE o.deleted_at IS NULL AND o.tracking_status IN ('ROUTES_IN_PROGRESS', 'ROUTES_READY') AND NOT ${HAS_ROUTE}
         AND o.updated_at < NOW() - INTERVAL '24 hours'`
    ),
    earnedThisMonth(ctx),
    listAuditEntries({ limit: 6 }),
    countWaitingDrivers(),
  ]);
  const p = pipeline.rows[0] ?? {};
  const u = users.rows[0] ?? {};
  const low = lowRatings.rows;
  const stuckIds = stuck.rows.map((r) => Number(r.id));
  const firstLow = low[0];
  const tasks = [
    task("drivers", waitingDrivers, "Approve new drivers", "Drivers are waiting for your approval.", "/admin/users?role=driver&status=waiting"),
    task("pitstops", Number(pending.rows[0]?.n ?? 0), "Review Pit-Stop boxes", "Providers are waiting for approval.", "/admin/pitstops"),
    task("stuck", stuckIds.length, "Orders without drivers", "Still looking for drivers after a day.", oneOrMany(stuckIds, (id) => `/orders/${id}`, "/admin/orders?view=open"), "warning"),
    task("problems", Number(problems.rows[0]?.n ?? 0), "Pit-Stop problems", "Packages with a reported problem.", "/admin/pitstops", "warning"),
    task(
      "ratings",
      low.length,
      "Low ratings",
      "1 or 2 stars in the last 30 days.",
      firstLow ? `/admin/users/${firstLow.target_user_id}?tab=${firstLow.target_type === "driver" ? "driver" : "pitstop"}` : "/admin/users",
      "warning"
    ),
    task("suspended", Number(u.suspended ?? 0), "Suspended accounts", "Make them active again when sorted.", "/admin/users?status=suspended", "info"),
  ].filter((t): t is DashTask => t !== null);
  const running = Number(p.new ?? 0) + Number(p.planning ?? 0) + Number(p.scheduled ?? 0) + Number(p.moving ?? 0);

  return {
    role: "admin",
    currency: earned.currency,
    tiles: [
      { key: "running", label: "Orders running", value: running, format: "count", hint: `${Number(p.moving ?? 0)} on the road`, href: "/admin/orders" },
      { key: "delivered", label: "Delivered", value: Number(p.delivered ?? 0), format: "count", hint: "This month", href: "/admin/orders?view=delivered" },
      { key: "users", label: "Active users", value: Number(u.active ?? 0), format: "count", hint: `${Number(u.joined ?? 0)} joined this month`, href: "/admin/users" },
      { key: "fees", label: "Platform fees", value: earned.amount, format: "money", hint: "Booking fees this month", href: "/earnings" },
    ],
    tasks,
    recent: [],
    packages: [],
    pipeline: [
      { key: "new", label: "New", count: Number(p.new ?? 0), href: "/admin/orders?view=open" },
      { key: "planning", label: "Finding drivers", count: Number(p.planning ?? 0), href: "/admin/orders?view=open" },
      { key: "scheduled", label: "Scheduled", count: Number(p.scheduled ?? 0), href: "/track" },
      { key: "moving", label: "On the road", count: Number(p.moving ?? 0), href: "/track" },
      { key: "delivered", label: "Delivered", count: Number(p.delivered ?? 0), href: "/admin/orders?view=delivered" },
      { key: "closed", label: "Cancelled", count: Number(p.closed ?? 0), href: "/admin/orders?view=closed" },
    ],
    changes,
  };
}

export async function getDashboardOverview(ctx: OrderContext): Promise<DashboardOverview> {
  switch (ctx.role) {
    case "sender":
      return sellerOverview(ctx);
    case "receiver":
      return buyerOverview(ctx);
    case "driver":
      return driverOverview(ctx);
    case "pitstop":
      return pitstopOverview(ctx);
    case "admin":
      return adminOverview(ctx);
    default:
      return { role: ctx.role, currency: "USD", tiles: [], tasks: [], recent: [], packages: [], pipeline: [], changes: [] };
  }
}
