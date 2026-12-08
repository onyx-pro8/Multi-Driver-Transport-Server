import { pool } from "../database";
import { quantityText } from "../utils/format";
import type { OrderContext } from "./order.service";

/**
 * Earnings, per order and per period, for each participant:
 *  - Seller: goods sales recorded as paid (and refunds, and money still due).
 *  - Driver: segment fees on confirmed routes, earned once the order is delivered.
 *  - Pit-Stop provider: storage fees from released packages.
 *  - System Admin: the platform's booking fee on each segment, with every flow.
 *
 * The platform fee is the booking fee of a system-priced segment. A driver's own
 * price goes to the driver in full.
 */

export class EarningsError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export type EarningsGroup = "day" | "week" | "month";
export type EarningsTone = "success" | "waiting" | "danger" | "neutral" | "done" | "transit";

export interface EarningsTotal {
  key: string;
  label: string;
  amount: number;
  count: number;
  hint: string;
  tone: EarningsTone;
}

export interface EarningsPeriod {
  key: string;
  label: string;
  start: string;
  amount: number;
  count: number;
}

export interface EarningsItem {
  id: string;
  order_id: number;
  date: string;
  title: string;
  subtitle: string;
  amount: number;
  status: string;
  tone: EarningsTone;
  /** Counted in the main total and the period chart. */
  counted: boolean;
  breakdown: { label: string; amount: number }[];
}

export interface EarningsReport {
  role: "sender" | "driver" | "pitstop" | "admin";
  heading: string;
  /** What the period chart adds up. */
  measure: string;
  from: string;
  to: string;
  group: EarningsGroup;
  currency: string;
  totals: EarningsTotal[];
  periods: EarningsPeriod[];
  items: EarningsItem[];
}

const MAX_RANGE_DAYS = 731;
const round = (n: number) => Math.round(n * 100) / 100;
const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function parseDay(text: string | undefined, fallback: Date): Date {
  if (!text) return fallback;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) throw new EarningsError("Dates look like 2026-12-31");
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(d.getTime()) || ymd(d) !== text) throw new EarningsError("That date does not exist");
  return d;
}

function range(input: { from?: string; to?: string; group?: string }) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const defaultFrom = new Date(today);
  defaultFrom.setDate(defaultFrom.getDate() - 29);
  const from = parseDay(input.from, defaultFrom);
  const toDay = parseDay(input.to, today);
  if (toDay < from) throw new EarningsError("The end date is before the start date");
  const days = Math.round((toDay.getTime() - from.getTime()) / 86_400_000) + 1;
  if (days > MAX_RANGE_DAYS) throw new EarningsError("Choose up to two years at a time");
  const to = new Date(toDay);
  to.setHours(23, 59, 59, 999);
  let group: EarningsGroup =
    input.group === "day" || input.group === "week" || input.group === "month"
      ? input.group
      : days <= 14
        ? "day"
        : days <= 92
          ? "week"
          : "month";
  if (group === "day" && days > 92) group = "week";
  return { from, to, toDay, group };
}

function bucketStart(d: Date, group: EarningsGroup): Date {
  const b = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (group === "week") b.setDate(b.getDate() - ((b.getDay() + 6) % 7)); // Monday
  if (group === "month") b.setDate(1);
  return b;
}

function bucketLabel(start: Date, group: EarningsGroup): string {
  if (group === "month") return start.toLocaleDateString("en-US", { month: "short", year: "numeric" });
  const text = start.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return group === "week" ? `Week of ${text}` : text;
}

/** Every bucket in the range, so quiet periods show as zero. */
function periodsFor(items: EarningsItem[], from: Date, to: Date, group: EarningsGroup): EarningsPeriod[] {
  const buckets = new Map<string, EarningsPeriod>();
  for (let cursor = bucketStart(from, group); cursor <= to; ) {
    const key = ymd(cursor);
    buckets.set(key, { key, label: bucketLabel(cursor, group), start: key, amount: 0, count: 0 });
    const next = new Date(cursor);
    if (group === "day") next.setDate(next.getDate() + 1);
    else if (group === "week") next.setDate(next.getDate() + 7);
    else next.setMonth(next.getMonth() + 1);
    cursor = next;
  }
  for (const item of items) {
    if (!item.counted) continue;
    const bucket = buckets.get(ymd(bucketStart(new Date(item.date), group)));
    if (!bucket) continue;
    bucket.amount = round(bucket.amount + item.amount);
    bucket.count += 1;
  }
  return Array.from(buckets.values());
}

function inRange(date: Date | null, from: Date, to: Date): boolean {
  return date != null && date >= from && date <= to;
}

/**
 * Work not finished yet (a confirmed delivery, a package still in storage) is
 * listed whenever the range reaches today, whatever its planned date.
 */
function showsOpenWork(to: Date): boolean {
  return to.getTime() >= new Date().setHours(0, 0, 0, 0);
}

const sum = (items: EarningsItem[], pick: (i: EarningsItem) => boolean) =>
  round(items.filter(pick).reduce((total, i) => total + i.amount, 0));

function total(key: string, label: string, items: EarningsItem[], pick: (i: EarningsItem) => boolean, hint: string, tone: EarningsTone): EarningsTotal {
  return { key, label, amount: sum(items, pick), count: items.filter(pick).length, hint, tone };
}

const dateOf = (v: unknown) => (v ? new Date(String(v)) : null);

// ---------------------------------------------------------------------------

async function sellerReport(userId: number, from: Date, to: Date): Promise<Omit<EarningsReport, "from" | "to" | "group" | "periods">> {
  const result = await pool.query(
    `SELECT o.id, o.created_at, o.paid_at, o.refunded_at, o.payment_status, o.payment_method, o.tracking_status,
            o.goods_total, o.currency, o.product_qty, COALESCE(p.name, o.package_description) AS title, p.unit,
            u.full_name AS buyer_name
     FROM orders o
     LEFT JOIN products p ON p.id = o.product_id
     JOIN users u ON u.id = o.receiver_user_id
     WHERE o.sender_user_id = $1 AND o.goods_total IS NOT NULL AND o.tracking_status <> 'REJECTED'
       AND o.deleted_at IS NULL
       AND (o.created_at BETWEEN $2 AND $3 OR o.paid_at BETWEEN $2 AND $3 OR o.refunded_at BETWEEN $2 AND $3)
     ORDER BY COALESCE(o.refunded_at, o.paid_at, o.created_at) DESC`,
    [userId, from, to]
  );
  const items: EarningsItem[] = [];
  for (const r of result.rows) {
    const status = String(r.payment_status);
    const cancelled = String(r.tracking_status) === "CANCELLED";
    const paidAt = dateOf(r.paid_at);
    const refundedAt = dateOf(r.refunded_at);
    const createdAt = dateOf(r.created_at)!;
    const date = status === "refunded" ? refundedAt : status === "paid" ? paidAt : createdAt;
    if (!inRange(date, from, to)) continue;
    const qty = r.product_qty != null ? quantityText(Number(r.product_qty), r.unit == null ? null : String(r.unit)) : "";
    items.push({
      id: `order-${r.id}`,
      order_id: Number(r.id),
      date: date!.toISOString(),
      title: String(r.title ?? `Order #${r.id}`),
      subtitle: `${String(r.buyer_name ?? "Buyer")}${qty ? ` · ${qty}` : ""}`,
      amount: Number(r.goods_total),
      status: status === "paid" ? "Paid" : status === "refunded" ? "Refunded" : cancelled ? "Cancelled" : "Waiting for payment",
      tone: status === "paid" ? "success" : status === "refunded" ? "danger" : cancelled ? "neutral" : "waiting",
      counted: status === "paid",
      breakdown: [],
    });
  }
  return {
    role: "sender",
    heading: "Sales",
    measure: "Payments received",
    currency: String(result.rows[0]?.currency ?? "USD"),
    totals: [
      total("received", "Received", items, (i) => i.status === "Paid", "Orders you marked paid", "success"),
      total("due", "Waiting for payment", items, (i) => i.status === "Waiting for payment", "Open orders not paid yet", "waiting"),
      total("refunded", "Refunded", items, (i) => i.status === "Refunded", "Paid back to buyers", "danger"),
    ],
    items,
  };
}

/** Segments the driver confirmed on routes every driver confirmed. */
async function driverSegments(where: string, params: unknown[]) {
  return pool.query(
    `SELECT sc.id AS segment_id, sc.segment_index, sc.final_cost, sc.booking_fee, sc.cost_status, sc.transporter_id,
            o.id AS order_id, o.tracking_status, o.received_at, o.route_schedule_at, o.created_at, o.currency,
            COALESCE(p.name, o.package_description) AS title, su.full_name AS seller_name, du.full_name AS driver_name,
            (SELECT COUNT(*)::int FROM route_segment_costs x WHERE x.route_id = sc.route_id) AS segment_count
     FROM segment_confirmations c
     JOIN route_segment_costs sc ON sc.id = c.segment_id
     JOIN order_routes r ON r.id = sc.route_id
     JOIN route_selections rs ON rs.selected_route_id = r.id AND rs.status = 'confirmed'
     JOIN orders o ON o.id = r.order_id
     LEFT JOIN products p ON p.id = o.product_id
     JOIN users su ON su.id = o.sender_user_id
     JOIN users du ON du.id = sc.transporter_id
     WHERE c.status = 'accepted' AND o.deleted_at IS NULL ${where}`,
    params
  );
}

function platformFee(r: Record<string, unknown>): number {
  return String(r.cost_status) === "calculated" && r.booking_fee != null ? Number(r.booking_fee) : 0;
}

async function driverReport(userId: number, from: Date, to: Date): Promise<Omit<EarningsReport, "from" | "to" | "group" | "periods">> {
  const result = await driverSegments(`AND c.transporter_id = $1`, [userId]);
  const items: EarningsItem[] = [];
  for (const r of result.rows) {
    const delivered = String(r.tracking_status) === "DELIVERED";
    const date = dateOf(r.received_at) ?? dateOf(r.route_schedule_at) ?? dateOf(r.created_at)!;
    if (delivered ? !inRange(date, from, to) : !showsOpenWork(to)) continue;
    const fee = Number(r.final_cost ?? 0);
    const cut = platformFee(r);
    items.push({
      id: `segment-${r.segment_id}`,
      order_id: Number(r.order_id),
      date: date.toISOString(),
      title: String(r.title ?? `Order #${r.order_id}`),
      subtitle: `Segment ${Number(r.segment_index) + 1} of ${Number(r.segment_count)} · ${String(r.seller_name ?? "")}`,
      amount: round(fee - cut),
      status: delivered ? "Delivered" : "Upcoming",
      tone: delivered ? "success" : "transit",
      counted: delivered,
      breakdown: cut > 0 ? [{ label: "Segment price", amount: fee }, { label: "Booking fee", amount: -cut }] : [],
    });
  }
  items.sort((a, b) => b.date.localeCompare(a.date));
  return {
    role: "driver",
    heading: "Segment fees",
    measure: "Fees for delivered segments",
    currency: String(result.rows[0]?.currency ?? "USD"),
    totals: [
      total("earned", "Earned", items, (i) => i.counted, "Segments on delivered orders", "success"),
      total("upcoming", "Upcoming", items, (i) => !i.counted, "Confirmed, not delivered yet", "transit"),
    ],
    items,
  };
}

async function providerReport(userId: number, from: Date, to: Date): Promise<Omit<EarningsReport, "from" | "to" | "group" | "periods">> {
  const result = await pool.query(
    `SELECT b.id, b.order_id, b.status, b.package_number, b.stored_at, b.released_at, b.fee, b.hours_billed, b.rate_per_hour,
            s.name AS storage_name, td.full_name AS to_name, o.currency
     FROM pitstop_bookings b
     JOIN pitstop_storages s ON s.id = b.storage_id
     JOIN users td ON td.id = b.to_driver_id
     JOIN orders o ON o.id = b.order_id
     WHERE s.owner_user_id = $1 AND b.status IN ('stored', 'released')`,
    [userId]
  );
  const now = new Date();
  const items: EarningsItem[] = [];
  for (const r of result.rows) {
    const released = String(r.status) === "released";
    const date = released ? dateOf(r.released_at)! : dateOf(r.stored_at)!;
    if (released ? !inRange(date, from, to) : !showsOpenWork(to)) continue;
    const rate = Number(r.rate_per_hour ?? 0);
    const hours = released
      ? Number(r.hours_billed ?? 0)
      : Math.max(1, Math.ceil((now.getTime() - date.getTime()) / 3_600_000 - 1e-9));
    const amount = released ? Number(r.fee ?? 0) : round(hours * rate);
    items.push({
      id: `booking-${r.id}`,
      order_id: Number(r.order_id),
      date: date.toISOString(),
      title: `${String(r.package_number)} · ${String(r.storage_name)}`,
      subtitle: released ? `Collected by ${String(r.to_name)}` : `Waiting for ${String(r.to_name)}`,
      amount,
      status: released ? "Released" : "In storage",
      tone: released ? "success" : "waiting",
      counted: released,
      breakdown: [{ label: `${hours} h × $${rate.toFixed(2)}`, amount }],
    });
  }
  items.sort((a, b) => b.date.localeCompare(a.date));
  return {
    role: "pitstop",
    heading: "Storage fees",
    measure: "Fees for released packages",
    currency: String(result.rows[0]?.currency ?? "USD"),
    totals: [
      total("earned", "Earned", items, (i) => i.counted, "Packages released", "success"),
      total("stored", "In storage now", items, (i) => !i.counted, "Fee so far, paid on release", "waiting"),
    ],
    items,
  };
}

async function adminReport(from: Date, to: Date): Promise<Omit<EarningsReport, "from" | "to" | "group" | "periods">> {
  const segments = await driverSegments("", []);
  const orders = new Map<number, { rows: Record<string, unknown>[] }>();
  for (const r of segments.rows) {
    const id = Number(r.order_id);
    if (!orders.has(id)) orders.set(id, { rows: [] });
    orders.get(id)!.rows.push(r);
  }
  const ids = Array.from(orders.keys());
  const extra = ids.length
    ? await pool.query(
        `SELECT o.id, o.goods_total, o.storage_fee, o.payment_status, ru.full_name AS buyer_name
         FROM orders o JOIN users ru ON ru.id = o.receiver_user_id WHERE o.id = ANY($1::int[])`,
        [ids]
      )
    : { rows: [] as Record<string, unknown>[] };
  const info = new Map(extra.rows.map((r) => [Number(r.id), r]));
  const items: EarningsItem[] = [];
  for (const [orderId, { rows }] of orders) {
    const first = rows[0];
    const delivered = String(first.tracking_status) === "DELIVERED";
    const date = dateOf(first.received_at) ?? dateOf(first.route_schedule_at) ?? dateOf(first.created_at)!;
    if (delivered ? !inRange(date, from, to) : !showsOpenWork(to)) continue;
    const platform = round(rows.reduce((s, r) => s + platformFee(r), 0));
    const drivers = round(rows.reduce((s, r) => s + Number(r.final_cost ?? 0) - platformFee(r), 0));
    const o = info.get(orderId);
    const goods = Number(o?.goods_total ?? 0);
    const storage = Number(o?.storage_fee ?? 0);
    items.push({
      id: `order-${orderId}`,
      order_id: orderId,
      date: date.toISOString(),
      title: String(first.title ?? `Order #${orderId}`),
      subtitle: `${String(first.seller_name ?? "")} → ${String(o?.buyer_name ?? "")} · ${rows.length} segment${rows.length === 1 ? "" : "s"}`,
      amount: platform,
      status: delivered ? "Delivered" : "Upcoming",
      tone: delivered ? "success" : "transit",
      counted: delivered,
      breakdown: [
        { label: "Goods", amount: goods },
        { label: "Drivers", amount: drivers },
        { label: "Pit-Stop storage", amount: storage },
        { label: "Platform fee", amount: platform },
      ],
    });
  }
  items.sort((a, b) => b.date.localeCompare(a.date));
  const flow = (label: string, i: EarningsItem) => i.breakdown.find((b) => b.label === label)?.amount ?? 0;
  const delivered = items.filter((i) => i.counted);
  const goodsPaid = await pool.query(
    `SELECT COALESCE(SUM(goods_total), 0) AS amount, COUNT(*)::int AS n FROM orders
     WHERE payment_status = 'paid' AND paid_at BETWEEN $1 AND $2 AND deleted_at IS NULL`,
    [from, to]
  );
  const storage = await pool.query(
    `SELECT COALESCE(SUM(fee), 0) AS amount, COUNT(*)::int AS n FROM pitstop_bookings
     WHERE status = 'released' AND released_at BETWEEN $1 AND $2`,
    [from, to]
  );
  return {
    role: "admin",
    heading: "Platform",
    measure: "Platform fees on delivered orders",
    currency: "USD",
    totals: [
      total("platform", "Platform fees", items, (i) => i.counted, "Booking fees on delivered orders", "success"),
      total("upcoming", "Upcoming fees", items, (i) => !i.counted, "Confirmed, not delivered yet", "transit"),
      {
        key: "drivers",
        label: "Paid to drivers",
        amount: round(delivered.reduce((s, i) => s + flow("Drivers", i), 0)),
        count: delivered.length,
        hint: "Segment fees on delivered orders",
        tone: "neutral",
      },
      {
        key: "goods",
        label: "Goods sales",
        amount: round(Number(goodsPaid.rows[0].amount)),
        count: Number(goodsPaid.rows[0].n),
        hint: "Recorded as paid by sellers",
        tone: "neutral",
      },
      {
        key: "storage",
        label: "Pit-Stop storage",
        amount: round(Number(storage.rows[0].amount)),
        count: Number(storage.rows[0].n),
        hint: "Released packages",
        tone: "neutral",
      },
    ],
    items,
  };
}

export async function getEarnings(ctx: OrderContext, query: { from?: string; to?: string; group?: string }): Promise<EarningsReport> {
  const { from, to, toDay, group } = range(query);
  let report: Omit<EarningsReport, "from" | "to" | "group" | "periods">;
  if (ctx.role === "sender") report = await sellerReport(ctx.userId, from, to);
  else if (ctx.role === "driver") report = await driverReport(ctx.userId, from, to);
  else if (ctx.role === "pitstop") report = await providerReport(ctx.userId, from, to);
  else if (ctx.role === "admin") report = await adminReport(from, to);
  else throw new EarningsError("Buyers have no earnings", 403);
  return { ...report, from: ymd(from), to: ymd(toDay), group, periods: periodsFor(report.items, from, to, group) };
}
