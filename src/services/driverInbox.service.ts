import { cellToLatLng, latLngToCell } from "h3-js";
import { pool } from "../database";
import { PAYMENT_CURRENCY } from "../models/payments.model";
import { driverCard, type DriverCard } from "./cardPayment.service";
import { getMdtmsSettings } from "./mdtmsSettings.service";
import { driverApprovalBlock, isDriverApproved, unapprovedDrivers } from "./driverApproval.service";
import { createUserNotification, notifyUsers } from "./notification.service";
import { OrderError, getOrderById, type OrderContext } from "./order.service";
import {
  EXTENSION_RADIUS_KM,
  ORDER_H3_RESOLUTION,
  openEndsOfOrder,
  previewOrderZoneConnectionsForOrder,
  type OrderDraftGap,
  type OrderEnd,
} from "./orderZoneConnection.service";
import { blockedPayees, isPayoutBlocked } from "./payoutAccount.service";
import {
  RouteCostError,
  compareOrderRoutes,
  getRouteCostSummary,
  listTransporterQuoteRequests,
  pricedZoneIdForSegment,
  recalculateRouteCostsForOrder,
  recalculateRouteSummaries,
  zoneMinimumFee,
} from "./routeCost.service";
import {
  RouteConfirmationError,
  confirmSegment,
  listTransporterConfirmations,
  rejectSegment,
  selectRoute,
} from "./route_confirmation.service";
import { resolveHandoverPitstops } from "./zoneCapability.service";
import { searchApprovedStorages } from "./pitstop.service";
import { joinNames, sizeInches } from "../utils/format";
import { isPffPaymentMethod } from "../utils/paymentFlow";
import type { OrderResponse } from "../models/order.model";

/**
 * Driver "Response" inbox (Draft) and the rules behind it:
 *
 *  - SEGMENT-COST-REQUEST: price a segment, or confirm the chosen route at
 *    the proposed fee, ask for a different fee, pickup time or Pit-Stop
 *    (the seller approves each change), or reject. Requests expire after
 *    the admin's reply time; the next route without that driver is then
 *    offered automatically.
 *  - SEGMENT-EXTENSION-REQUEST: when no route reaches the buyer, a driver is
 *    asked to leave their zone for an extra fee and time, for that order only.
 *    No zone over the pickup or the drop-off: its nearest driver within 25 km
 *    is asked to go there, then the next nearest. A gap between two zones: the
 *    driver before it is asked to cover it, then the driver after it.
 *  - SHIPMENT-NOTIFICATION: "you won this shipment", with times.
 *  - TRANSFER-NOTIFICATION: a reminder before each hand-off.
 */

export class InboxError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const SYSTEM: OrderContext = { userId: 0, role: "admin" };
const DEFAULT_LEG_HOURS = 0.5;

function money(n: number | null | undefined): string {
  return n == null ? "—" : `$${Number(n).toFixed(2)}`;
}

function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLng = ((bLng - aLng) * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function timeText(d: Date | null): string {
  if (!d) return "to be set";
  return d.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

// ---------------------------------------------------------------------------
// Inbox
// ---------------------------------------------------------------------------

export interface SegmentChange {
  id: number;
  order_id: number;
  segment_id: number;
  segment_index: number;
  driver_id: number;
  driver_name: string;
  kind: "fee" | "pickup_time" | "pitstop";
  old_value: unknown;
  new_value: unknown;
  /** Plain words for the change, e.g. "Fee $12.00 → $15.00". */
  summary: string;
  note: string | null;
  status: "pending" | "approved" | "declined" | "withdrawn";
  created_at: string;
  responded_at: string | null;
}

export interface InboxCostRequest {
  /** Shown as "SEGMENT-COST-REQUEST #<number>": order and segment. */
  number: string;
  kind: "price" | "confirm";
  order_id: number;
  route_id: number;
  segment_id: number;
  segment_index: number;
  from_label: string;
  to_label: string;
  product_name: string | null;
  quantity: number | null;
  unit: string | null;
  temperature: string | null;
  delivery_date: string | null;
  delivery_slot: string | null;
  package_weight_lbs: number | null;
  package_dimensions_in: string | null;
  distance_km: number | null;
  proposed_fee: number | null;
  minimum_fee: number | null;
  /** What this driver asked on top for leaving their zone, to count into a price they set themselves. */
  extension_fee: number | null;
  currency: string;
  sent_at: string;
  expires_at: string | null;
  changes: SegmentChange[];
  status: "open" | "waiting_seller";
}

/** Beside a gap, "before" or "after" it; or the address no zone covers. */
export type ExtensionSide = "before" | "after" | OrderEnd;

export interface InboxExtensionRequest {
  id: number;
  number: string;
  order_id: number;
  zone_name: string;
  /** The zone beyond the gap and its driver; null when the driver goes to an address instead. */
  target_zone_name: string | null;
  target_driver_name: string | null;
  side: ExtensionSide;
  /** Where to go for side "pickup" (the seller) or "dropoff" (the buyer). */
  address: string | null;
  gap_km: number | null;
  handoff_lat: number | null;
  handoff_lng: number | null;
  extra_fee: number | null;
  extra_minutes: number | null;
  status: "pending" | "accepted" | "declined" | "expired" | "cancelled";
  product_name: string | null;
  delivery_date: string | null;
  delivery_slot: string | null;
  expires_at: string;
  created_at: string;
}

export interface InboxMessage {
  id: number;
  number: string;
  kind: "shipment" | "transfer";
  order_id: number | null;
  route_id: number | null;
  segment_index: number | null;
  title: string;
  body: string;
  data: Record<string, unknown>;
  read_at: string | null;
  created_at: string;
}

export interface DriverInbox {
  cost_requests: InboxCostRequest[];
  extension_requests: InboxExtensionRequest[];
  shipments: InboxMessage[];
  transfers: InboxMessage[];
  counts: { cost_requests: number; extension_requests: number; shipments: number; transfers: number };
  response_timeout_minutes: number;
}

interface OrderBrief {
  id: number;
  tracking_status: string;
  product_name: string | null;
  quantity: number | null;
  unit: string | null;
  temperature: string | null;
  delivery_date: string | null;
  delivery_slot: string | null;
  sender_user_id: number;
  receiver_user_id: number;
}

async function loadOrderBriefs(orderIds: number[]): Promise<Map<number, OrderBrief>> {
  const map = new Map<number, OrderBrief>();
  if (orderIds.length === 0) return map;
  const result = await pool.query(
    `SELECT o.id, o.tracking_status, o.product_qty, o.temperature, o.delivery_slot,
            to_char(o.delivery_date, 'YYYY-MM-DD') AS delivery_date,
            o.sender_user_id, o.receiver_user_id, p.name AS product_name, p.unit
     FROM orders o LEFT JOIN products p ON p.id = o.product_id
     WHERE o.id = ANY($1::int[])`,
    [orderIds]
  );
  for (const r of result.rows) {
    map.set(Number(r.id), {
      id: Number(r.id),
      tracking_status: String(r.tracking_status),
      product_name: r.product_name == null ? null : String(r.product_name),
      quantity: r.product_qty == null ? null : Number(r.product_qty),
      unit: r.unit == null ? null : String(r.unit),
      temperature: r.temperature == null ? null : String(r.temperature),
      delivery_date: r.delivery_date == null ? null : String(r.delivery_date),
      delivery_slot: r.delivery_slot == null ? null : String(r.delivery_slot),
      sender_user_id: Number(r.sender_user_id),
      receiver_user_id: Number(r.receiver_user_id),
    });
  }
  return map;
}

const CLOSED = new Set(["CANCELLED", "REJECTED", "DELIVERED"]);

function changeSummary(kind: string, oldValue: unknown, newValue: unknown, pitstops: Map<number, string>): string {
  if (kind === "fee") return `Fee ${money(oldValue as number)} → ${money(newValue as number)}`;
  if (kind === "pickup_time") {
    const before = oldValue ? timeText(new Date(String(oldValue))) : "planned time";
    return `Pickup ${before} → ${timeText(new Date(String(newValue)))}`;
  }
  const from = oldValue == null ? "none" : pitstops.get(Number(oldValue)) ?? `#${oldValue}`;
  return `Pit-Stop ${from} → ${pitstops.get(Number(newValue)) ?? `#${newValue}`}`;
}

async function loadChanges(where: string, params: unknown[]): Promise<SegmentChange[]> {
  const result = await pool.query(
    `SELECT c.*, u.full_name AS driver_name, sc.segment_index
     FROM segment_change_requests c
     JOIN users u ON u.id = c.driver_id
     JOIN route_segment_costs sc ON sc.id = c.segment_id
     WHERE ${where}
     ORDER BY c.created_at DESC`,
    params
  );
  const pitstopIds = new Set<number>();
  for (const r of result.rows) {
    if (r.kind !== "pitstop") continue;
    if (r.old_value != null) pitstopIds.add(Number(r.old_value));
    if (r.new_value != null) pitstopIds.add(Number(r.new_value));
  }
  const names = new Map<number, string>();
  if (pitstopIds.size) {
    const ps = await pool.query(`SELECT id, name FROM pitstop_storages WHERE id = ANY($1::int[])`, [[...pitstopIds]]);
    for (const p of ps.rows) names.set(Number(p.id), String(p.name));
  }
  return result.rows.map((r) => ({
    id: Number(r.id),
    order_id: Number(r.order_id),
    segment_id: Number(r.segment_id),
    segment_index: Number(r.segment_index),
    driver_id: Number(r.driver_id),
    driver_name: String(r.driver_name ?? ""),
    kind: r.kind,
    old_value: r.old_value,
    new_value: r.new_value,
    summary: changeSummary(String(r.kind), r.old_value, r.new_value, names),
    note: r.note == null ? null : String(r.note),
    status: r.status,
    created_at: new Date(r.created_at).toISOString(),
    responded_at: r.responded_at ? new Date(r.responded_at).toISOString() : null,
  }));
}

export async function listDriverInbox(driverId: number): Promise<DriverInbox> {
  const ctx: OrderContext = { userId: driverId, role: "driver" };
  const settings = await getMdtmsSettings();
  const timeoutMs = settings.response_timeout_minutes * 60_000;

  const [quotes, confirmations, declines] = await Promise.all([
    listTransporterQuoteRequests(ctx),
    listTransporterConfirmations(ctx),
    pool.query(`SELECT order_id FROM order_driver_declines WHERE driver_id = $1`, [driverId]),
  ]);
  const declined = new Set(declines.rows.map((r) => Number(r.order_id)));
  const pendingConfirms = confirmations.filter((c) => c.status === "pending" && c.is_current_selection);
  const orderIds = [...new Set([...quotes.map((q) => q.order_id), ...pendingConfirms.map((c) => c.order_id)])];
  const briefs = await loadOrderBriefs(orderIds);
  // Once the seller has chosen a route, prices for the other routes are not needed.
  const chosen = orderIds.length
    ? await pool.query(
        `SELECT order_id FROM route_selections
         WHERE order_id = ANY($1::int[]) AND status IN ('pending', 'partially_confirmed', 'confirmed')`,
        [orderIds]
      )
    : { rows: [] as { order_id: number }[] };
  const routeChosen = new Set(chosen.rows.map((r) => Number(r.order_id)));

  // Minimum fee and priced zone for each confirm segment.
  const segRows = pendingConfirms.length
    ? (
        await pool.query(
          `SELECT sc.id, sc.from_node_id, sc.to_node_id, sc.segment_index, r.zone_ids, rcr.sent_at
           FROM route_segment_costs sc
           JOIN order_routes r ON r.id = sc.route_id
           LEFT JOIN route_confirmation_requests rcr ON rcr.segment_id = sc.id
           WHERE sc.id = ANY($1::int[])`,
          [pendingConfirms.map((c) => c.segment_id)]
        )
      ).rows
    : [];
  const segInfo = new Map<number, { zoneId: number | null; sentAt: Date | null }>();
  for (const r of segRows) {
    segInfo.set(Number(r.id), { zoneId: pricedZoneIdForSegment(r), sentAt: r.sent_at ? new Date(r.sent_at) : null });
  }
  const minimumCache = new Map<number, number | null>();
  const minimumFor = async (zoneId: number | null) => {
    if (zoneId == null) return null;
    if (!minimumCache.has(zoneId)) minimumCache.set(zoneId, await zoneMinimumFee(zoneId));
    return minimumCache.get(zoneId) ?? null;
  };

  const changes = await loadChanges(`c.driver_id = $1 AND c.status IN ('pending', 'declined')`, [driverId]);
  const changesBySegment = new Map<number, SegmentChange[]>();
  for (const c of changes) {
    if (!changesBySegment.has(c.segment_id)) changesBySegment.set(c.segment_id, []);
    changesBySegment.get(c.segment_id)!.push(c);
  }

  const agreed = await pool.query(
    `SELECT order_id, zone_id, SUM(extra_fee) AS fee FROM segment_extension_requests
     WHERE driver_id = $1 AND status = 'accepted' AND order_id = ANY($2::int[]) GROUP BY order_id, zone_id`,
    [driverId, quotes.map((q) => q.order_id)]
  );
  const agreedFees = new Map(agreed.rows.map((r) => [`${r.order_id}:${r.zone_id}`, Number(r.fee)]));

  const cost: InboxCostRequest[] = [];
  for (const q of quotes) {
    const brief = briefs.get(q.order_id);
    if (!brief || CLOSED.has(brief.tracking_status)) continue;
    if (declined.has(q.order_id) || routeChosen.has(q.order_id)) continue;
    const seg = q.segment;
    if (seg.cost_status !== "requested") continue;
    cost.push({
      number: `${q.order_id}-${seg.segment_index + 1}`,
      kind: "price",
      order_id: q.order_id,
      route_id: q.route_id,
      segment_id: seg.segment_id,
      segment_index: seg.segment_index,
      from_label: seg.from_label,
      to_label: seg.to_label,
      product_name: brief.product_name,
      quantity: brief.quantity,
      unit: brief.unit,
      temperature: brief.temperature,
      delivery_date: brief.delivery_date,
      delivery_slot: brief.delivery_slot,
      package_weight_lbs: q.package_weight_lbs,
      package_dimensions_in: q.package_dimensions_in,
      distance_km: seg.distance_km,
      proposed_fee: seg.calculated_cost,
      minimum_fee: await minimumFor(q.priced_zone_id),
      extension_fee: agreedFees.get(`${q.order_id}:${q.priced_zone_id}`) || null,
      currency: seg.currency,
      sent_at: q.updated_at,
      expires_at: null,
      changes: [],
      status: "open",
    });
  }
  for (const c of pendingConfirms) {
    const brief = briefs.get(c.order_id);
    if (!brief || CLOSED.has(brief.tracking_status)) continue;
    const info = segInfo.get(c.segment_id);
    const sentAt = info?.sentAt ?? new Date(c.sent_at);
    const segChanges = changesBySegment.get(c.segment_id) ?? [];
    cost.push({
      number: `${c.order_id}-${c.segment_index + 1}`,
      kind: "confirm",
      order_id: c.order_id,
      route_id: c.route_id,
      segment_id: c.segment_id,
      segment_index: c.segment_index,
      from_label: c.from_label,
      to_label: c.to_label,
      product_name: brief.product_name,
      quantity: brief.quantity,
      unit: brief.unit,
      temperature: brief.temperature,
      delivery_date: brief.delivery_date,
      delivery_slot: brief.delivery_slot,
      package_weight_lbs: c.package_weight_lbs,
      package_dimensions_in: c.package_dimensions_in,
      distance_km: c.distance_km,
      proposed_fee: c.final_cost,
      minimum_fee: await minimumFor(info?.zoneId ?? null),
      extension_fee: null,
      currency: c.currency,
      sent_at: sentAt.toISOString(),
      expires_at: new Date(sentAt.getTime() + timeoutMs).toISOString(),
      changes: segChanges,
      status: segChanges.some((x) => x.status === "pending") ? "waiting_seller" : "open",
    });
  }
  cost.sort((a, b) => new Date(b.sent_at).getTime() - new Date(a.sent_at).getTime());

  const ext = await pool.query(
    `SELECT e.*, z.zone_name, tz.zone_name AS target_zone_name, tu.full_name AS target_driver_name,
            p.name AS product_name, to_char(o.delivery_date, 'YYYY-MM-DD') AS delivery_date, o.delivery_slot,
            CASE e.side WHEN 'pickup' THEN o.sender_address WHEN 'dropoff' THEN o.destination_address END AS address
     FROM segment_extension_requests e
     JOIN driver_zones z ON z.id = e.zone_id
     LEFT JOIN driver_zones tz ON tz.id = e.target_zone_id
     LEFT JOIN users tu ON tu.id = tz.owner_user_id
     JOIN orders o ON o.id = e.order_id
     LEFT JOIN products p ON p.id = o.product_id
     WHERE e.driver_id = $1 AND o.deleted_at IS NULL
     ORDER BY (e.status = 'pending') DESC, e.created_at DESC
     LIMIT 50`,
    [driverId]
  );
  const extension_requests: InboxExtensionRequest[] = ext.rows.map((r) => ({
    id: Number(r.id),
    number: String(r.id),
    order_id: Number(r.order_id),
    zone_name: String(r.zone_name),
    target_zone_name: r.target_zone_name == null ? null : String(r.target_zone_name),
    target_driver_name: r.target_driver_name == null ? null : String(r.target_driver_name),
    side: r.side,
    address: r.address == null ? null : String(r.address),
    gap_km: r.gap_km == null ? null : Number(r.gap_km),
    handoff_lat: r.handoff_lat == null ? null : Number(r.handoff_lat),
    handoff_lng: r.handoff_lng == null ? null : Number(r.handoff_lng),
    extra_fee: r.extra_fee == null ? null : Number(r.extra_fee),
    extra_minutes: r.extra_minutes == null ? null : Number(r.extra_minutes),
    status: r.status,
    product_name: r.product_name == null ? null : String(r.product_name),
    delivery_date: r.delivery_date == null ? null : String(r.delivery_date),
    delivery_slot: r.delivery_slot == null ? null : String(r.delivery_slot),
    expires_at: new Date(r.expires_at).toISOString(),
    created_at: new Date(r.created_at).toISOString(),
  }));

  const msgs = await pool.query(
    `SELECT m.* FROM driver_messages m
     WHERE m.driver_id = $1
       AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = m.order_id AND o.deleted_at IS NOT NULL)
     ORDER BY m.created_at DESC, m.id DESC LIMIT 100`,
    [driverId]
  );
  const messages: InboxMessage[] = msgs.rows.map((r) => ({
    id: Number(r.id),
    number: String(r.id),
    kind: r.kind,
    order_id: r.order_id == null ? null : Number(r.order_id),
    route_id: r.route_id == null ? null : Number(r.route_id),
    segment_index: r.segment_index == null ? null : Number(r.segment_index),
    title: String(r.title),
    body: String(r.body),
    data: (r.data ?? {}) as Record<string, unknown>,
    read_at: r.read_at ? new Date(r.read_at).toISOString() : null,
    created_at: new Date(r.created_at).toISOString(),
  }));
  const shipments = messages.filter((m) => m.kind === "shipment");
  const transfers = messages.filter((m) => m.kind === "transfer");

  return {
    cost_requests: cost,
    extension_requests,
    shipments,
    transfers,
    counts: {
      cost_requests: cost.filter((c) => c.status === "open").length,
      extension_requests: extension_requests.filter((e) => e.status === "pending").length,
      shipments: shipments.filter((m) => !m.read_at).length,
      transfers: transfers.filter((m) => !m.read_at).length,
    },
    response_timeout_minutes: settings.response_timeout_minutes,
  };
}

export async function markMessageRead(messageId: number, driverId: number): Promise<void> {
  await pool.query(`UPDATE driver_messages SET read_at = COALESCE(read_at, NOW()) WHERE id = $1 AND driver_id = $2`, [
    messageId,
    driverId,
  ]);
}

// ---------------------------------------------------------------------------
// Cost requests: decline to price, and changes the seller approves
// ---------------------------------------------------------------------------

async function loadDriverSegment(segmentId: number, driverId: number, opts: { allowClosed?: boolean } = {}) {
  const result = await pool.query(
    `SELECT sc.*, r.order_id, r.zone_ids, r.id AS route_id,
            o.sender_user_id, o.receiver_user_id, o.tracking_status, o.delivery_slot, o.route_schedule_at,
            to_char(o.delivery_date, 'YYYY-MM-DD') AS delivery_date, o.temperature,
            u.full_name AS driver_name
     FROM route_segment_costs sc
     JOIN order_routes r ON r.id = sc.route_id
     JOIN orders o ON o.id = r.order_id
     JOIN users u ON u.id = sc.transporter_id
     WHERE sc.id = $1 AND o.deleted_at IS NULL`,
    [segmentId]
  );
  const row = result.rows[0];
  if (!row) throw new InboxError("Segment not found", 404);
  if (Number(row.transporter_id) !== driverId) throw new InboxError("This is not your segment", 403);
  if (!opts.allowClosed && CLOSED.has(String(row.tracking_status))) throw new InboxError("This order is closed", 409);
  return row;
}

/** Remember that a driver said no to an order, so the next route avoids them. */
export async function recordDriverDecline(
  orderId: number,
  driverId: number,
  kind: "price" | "route" | "timeout",
  reason: string | null
): Promise<void> {
  await pool.query(
    `INSERT INTO order_driver_declines (order_id, driver_id, kind, reason)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (order_id, driver_id) DO UPDATE SET kind = EXCLUDED.kind, reason = EXCLUDED.reason, created_at = NOW()`,
    [orderId, driverId, kind, reason?.trim() || null]
  );
}

/** The driver will not price this order; the seller is told to choose a route without them. */
export async function declinePriceRequest(segmentId: number, driverId: number, reason: string): Promise<void> {
  const seg = await loadDriverSegment(segmentId, driverId);
  if (seg.cost_status !== "requested" && seg.cost_status !== "missing") {
    throw new InboxError("This segment already has a price", 409);
  }
  await recordDriverDecline(Number(seg.order_id), driverId, "price", reason);
  await notifyUsers({
    user_ids: [Number(seg.sender_user_id)],
    order_id: Number(seg.order_id),
    type: "segment_rejected",
    title: `${seg.driver_name} will not price order #${seg.order_id}`,
    body: `${seg.driver_name} declined to price segment ${Number(seg.segment_index) + 1}${
      reason.trim() ? `: ${reason.trim()}` : "."
    } Choose a route without this driver.`,
    link: `/routes?orderId=${seg.order_id}`,
  });
}

/** A driver rejected the chosen route: remember it and offer the next route. */
export async function afterDriverRejected(orderId: number, driverId: number, reason: string): Promise<void> {
  await recordDriverDecline(orderId, driverId, "route", reason);
  const who = await pool.query(`SELECT full_name FROM users WHERE id = $1`, [driverId]);
  const name = String(who.rows[0]?.full_name ?? "A driver");
  await offerNextRoute(orderId, `${name} rejected the route${reason.trim() ? ` (${reason.trim()})` : ""}.`);
}

async function pendingConfirmation(segmentId: number) {
  const result = await pool.query(
    `SELECT c.*, rs.status AS selection_status
     FROM segment_confirmations c
     JOIN order_routes r ON r.id = c.route_id
     LEFT JOIN route_selections rs ON rs.order_id = r.order_id AND rs.selected_route_id = r.id
     WHERE c.segment_id = $1`,
    [segmentId]
  );
  return result.rows[0] ?? null;
}

/** Start and end of the order's delivery slot on the day the route runs. */
async function slotWindow(seg: { route_schedule_at: unknown; delivery_date: unknown; delivery_slot: unknown }) {
  const settings = await getMdtmsSettings();
  const base = seg.route_schedule_at
    ? new Date(String(seg.route_schedule_at))
    : seg.delivery_date
      ? new Date(`${String(seg.delivery_date)}T00:00:00`)
      : new Date();
  const day = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  const slot = String(seg.delivery_slot ?? "anytime");
  if (slot === "morning" || slot === "noon" || slot === "evening") {
    const at = (hhmm: string) => {
      const [h, m] = hhmm.split(":").map(Number);
      return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
    };
    return { start: at(settings.slot_hours[slot].start), end: at(settings.slot_hours[slot].end) };
  }
  return { start: day, end: new Date(day.getFullYear(), day.getMonth(), day.getDate(), 23, 59) };
}

export async function requestSegmentChange(
  segmentId: number,
  driverId: number,
  input: { kind: "fee" | "pickup_time" | "pitstop"; value: number | string; note?: string }
): Promise<SegmentChange> {
  const seg = await loadDriverSegment(segmentId, driverId);
  const conf = await pendingConfirmation(segmentId);
  if (!conf || conf.status !== "pending") {
    throw new InboxError("Changes can be asked for only while the route is waiting for your answer", 409);
  }

  let oldValue: unknown = null;
  let newValue: unknown;
  if (input.kind === "fee") {
    const fee = Number(input.value);
    if (!Number.isFinite(fee) || fee <= 0) throw new InboxError("Enter a fee above zero", 422);
    const zoneId = pricedZoneIdForSegment(seg);
    const minimum = zoneId == null ? null : await zoneMinimumFee(zoneId);
    if (minimum != null && fee < minimum) {
      throw new InboxError(`Your minimum fee for this zone is ${minimum.toFixed(2)}`, 422);
    }
    oldValue = seg.final_cost == null ? null : Number(seg.final_cost);
    if (oldValue === fee) throw new InboxError("That is already the fee", 422);
    newValue = Math.round(fee * 100) / 100;
  } else if (input.kind === "pickup_time") {
    const at = new Date(String(input.value));
    if (Number.isNaN(at.getTime())) throw new InboxError("Enter a valid pickup time", 422);
    const { start, end } = await slotWindow(seg);
    if (at < start || at > end) {
      throw new InboxError(`Pick a time in the order's slot: ${timeText(start)} to ${timeText(end)}`, 422);
    }
    if (conf.planned_pickup_at) {
      oldValue = new Date(conf.planned_pickup_at).toISOString();
    } else {
      const plan = await planRoute(Number(seg.route_id));
      const leg = plan.legs.find((l) => l.segment_id === segmentId);
      oldValue = leg ? leg.pickup_at.toISOString() : null;
    }
    if (oldValue === at.toISOString()) throw new InboxError("That is already the pickup time", 422);
    newValue = at.toISOString();
  } else {
    const storageId = Number(input.value);
    const ps = await pool.query(`SELECT id, status, temperature FROM pitstop_storages WHERE id = $1`, [storageId]);
    const storage = ps.rows[0];
    if (!storage || storage.status !== "approved") throw new InboxError("Choose an approved Pit-Stop", 422);
    const temp = String(seg.temperature ?? "normal");
    if ((temp === "chilled" || temp === "frozen") && storage.temperature !== temp) {
      throw new InboxError(`This order needs a ${temp} Pit-Stop`, 422);
    }
    const zoneId = pricedZoneIdForSegment(seg);
    const current = conf.pitstop_storage_id
      ? Number(conf.pitstop_storage_id)
      : zoneId == null
        ? null
        : Number((await pool.query(`SELECT pitstop_storage_id FROM driver_zones WHERE id = $1`, [zoneId])).rows[0]?.pitstop_storage_id ?? 0) || null;
    if (current === storageId) throw new InboxError("That Pit-Stop is already set", 422);
    oldValue = current;
    newValue = storageId;
  }

  // A newer ask of the same kind replaces the older one.
  await pool.query(
    `UPDATE segment_change_requests SET status = 'withdrawn', responded_at = NOW()
     WHERE segment_id = $1 AND kind = $2 AND status = 'pending'`,
    [segmentId, input.kind]
  );
  const inserted = await pool.query(
    `INSERT INTO segment_change_requests (order_id, route_id, segment_id, driver_id, kind, old_value, new_value, note)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8) RETURNING id`,
    [
      seg.order_id,
      seg.route_id,
      segmentId,
      driverId,
      input.kind,
      JSON.stringify(oldValue),
      JSON.stringify(newValue),
      input.note?.trim() || null,
    ]
  );
  const [change] = await loadChanges(`c.id = $1`, [Number(inserted.rows[0].id)]);
  await notifyUsers({
    user_ids: [Number(seg.sender_user_id)],
    order_id: Number(seg.order_id),
    type: "confirmation_request",
    title: `${seg.driver_name} asks for a change on order #${seg.order_id}`,
    body: `${change.summary} on segment ${Number(seg.segment_index) + 1}. Approve or decline it on the order.`,
    link: `/orders/${seg.order_id}`,
  });
  return change;
}

export async function listOrderChanges(orderId: number, ctx: OrderContext): Promise<SegmentChange[]> {
  const order = await getOrderById(orderId, ctx);
  if (!order) throw new InboxError("Order not found", 404);
  if (ctx.role !== "admin" && order.sender_user_id !== ctx.userId) throw new InboxError("Forbidden", 403);
  return loadChanges(`c.order_id = $1 AND c.status <> 'withdrawn'`, [orderId]);
}

/** The seller approves or declines a driver's change. Approving the last open change confirms the segment. */
export async function respondToChange(changeId: number, ctx: OrderContext, approve: boolean): Promise<SegmentChange> {
  const found = await pool.query(
    `SELECT c.*, o.sender_user_id FROM segment_change_requests c JOIN orders o ON o.id = c.order_id WHERE c.id = $1`,
    [changeId]
  );
  const change = found.rows[0];
  if (!change) throw new InboxError("Change not found", 404);
  if (ctx.role !== "admin" && Number(change.sender_user_id) !== ctx.userId) {
    throw new InboxError("Only the seller can answer this", 403);
  }
  if (change.status !== "pending") throw new InboxError("This change was already answered", 409);
  const conf = await pendingConfirmation(Number(change.segment_id));
  if (!conf || conf.status !== "pending") throw new InboxError("This route is no longer waiting for the driver", 409);

  const segmentId = Number(change.segment_id);
  const driverId = Number(change.driver_id);
  if (approve) {
    if (change.kind === "fee") {
      const fee = Number(change.new_value);
      await pool.query(
        `UPDATE route_segment_costs
         SET manual_cost = $2, final_cost = $2, cost_status = 'manual', cost_source = 'manual', updated_at = NOW()
         WHERE id = $1`,
        [segmentId, fee]
      );
      await recalculateRouteSummaries([Number(change.route_id)]);
    } else if (change.kind === "pickup_time") {
      await pool.query(`UPDATE segment_confirmations SET planned_pickup_at = $2 WHERE segment_id = $1`, [
        segmentId,
        new Date(String(change.new_value)),
      ]);
    } else {
      await pool.query(`UPDATE segment_confirmations SET pitstop_storage_id = $2 WHERE segment_id = $1`, [
        segmentId,
        Number(change.new_value),
      ]);
    }
  }
  await pool.query(`UPDATE segment_change_requests SET status = $2, responded_at = NOW() WHERE id = $1`, [
    changeId,
    approve ? "approved" : "declined",
  ]);

  const [updated] = await loadChanges(`c.id = $1`, [changeId]);
  if (approve) {
    const open = await pool.query(
      `SELECT 1 FROM segment_change_requests WHERE segment_id = $1 AND status = 'pending' LIMIT 1`,
      [segmentId]
    );
    // The driver offered to drive on these terms, so the deal is done.
    if (!open.rowCount) await confirmSegment(segmentId, driverId, { userId: driverId, role: "admin" });
    await createUserNotification({
      user_id: driverId,
      order_id: Number(change.order_id),
      type: "route_confirmed",
      title: `Change approved on order #${change.order_id}`,
      body: `${updated.summary}. ${open.rowCount ? "Other changes are still waiting." : "Your segment is confirmed."}`,
      link: "/inbox",
    });
  } else {
    // A fresh reply window to accept the original terms or reject.
    await pool.query(`UPDATE route_confirmation_requests SET sent_at = NOW() WHERE segment_id = $1 AND status = 'sent'`, [
      segmentId,
    ]);
    await createUserNotification({
      user_id: driverId,
      order_id: Number(change.order_id),
      type: "segment_rejected",
      title: `Change declined on order #${change.order_id}`,
      body: `The seller kept the original terms (${updated.summary}). Accept or reject the request in your inbox.`,
      link: "/inbox",
    });
  }
  return updated;
}

// ---------------------------------------------------------------------------
// Next route after a rejection or timeout
// ---------------------------------------------------------------------------

/** Drivers who turned this order down or let a request run out. */
async function excludedDrivers(orderId: number): Promise<Set<number>> {
  const result = await pool.query(`SELECT driver_id FROM order_driver_declines WHERE order_id = $1`, [orderId]);
  return new Set(result.rows.map((r) => Number(r.driver_id)));
}

/**
 * Offer the cheapest fully priced route that avoids every driver who said no
 * or did not answer. Delivery orders from a listing only; PFF orders keep
 * their two-route flow.
 */
export async function offerNextRoute(orderId: number, why: string): Promise<{ route_id: number | null }> {
  const order = await getOrderById(orderId, SYSTEM);
  if (!order || !order.product || order.shipping_method === "pickup") return { route_id: null };
  if (isPffPaymentMethod(order.payment_method) || CLOSED.has(order.tracking_status)) return { route_id: null };
  const seller: OrderContext = { userId: order.sender_user_id, role: "sender" };
  const excluded = await excludedDrivers(orderId);
  let routes: Awaited<ReturnType<typeof compareOrderRoutes>>["routes"] = [];
  try {
    routes = (await compareOrderRoutes(orderId, seller)).routes;
  } catch (err) {
    if (!(err instanceof RouteCostError)) throw err;
  }
  const tried = await pool.query(
    `SELECT DISTINCT c.route_id FROM segment_confirmations c JOIN order_routes r ON r.id = c.route_id
     WHERE r.order_id = $1`,
    [orderId]
  );
  const triedIds = new Set(tried.rows.map((r) => Number(r.route_id)));
  const transporters = routes.flatMap((r) => r.segments.map((s) => s.transporter_id));
  for (const id of await blockedPayees(transporters)) excluded.add(id);
  for (const id of await unapprovedDrivers(transporters)) excluded.add(id);
  const candidates = routes
    .filter((r) => !triedIds.has(r.route_id))
    .filter((r) => r.segments.length > 0 && r.segments.every((s) => s.final_cost != null))
    .filter((r) => r.segments.every((s) => !excluded.has(s.transporter_id)))
    .filter((r) => !order.card_payment || r.segments.every((s) => s.currency === PAYMENT_CURRENCY))
    .sort((a, b) => (a.total_final_cost ?? Infinity) - (b.total_final_cost ?? Infinity) || a.segment_count - b.segment_count);
  const next = candidates[0];
  if (!next) {
    await notifyUsers({
      user_ids: [order.sender_user_id],
      order_id: orderId,
      type: "segment_rejected",
      title: `Order #${orderId} needs a new route`,
      body: `${why} No other fully priced route avoids the drivers who said no. Search for routes again or cancel the order.`,
      link: `/routes?orderId=${orderId}`,
    });
    await notifyUsers({
      user_ids: [order.receiver_user_id],
      order_id: orderId,
      type: "segment_rejected",
      title: `Order #${orderId} is waiting for drivers`,
      body: "The seller is looking for another set of drivers for your order.",
      link: `/purchases/${orderId}`,
    });
    return { route_id: null };
  }
  try {
    await selectRoute(orderId, next.route_id, order.sender_user_id, seller);
  } catch (err) {
    if (err instanceof RouteConfirmationError) return { route_id: null };
    throw err;
  }
  await notifyUsers({
    user_ids: [order.sender_user_id],
    order_id: orderId,
    type: "confirmation_request",
    title: `Order #${orderId}: next route offered`,
    body: `${why} We asked the drivers on ${next.route_label} (${money(next.total_final_cost)}) instead.`,
    link: `/routes?orderId=${orderId}`,
  });
  return { route_id: next.route_id };
}

// ---------------------------------------------------------------------------
// SEGMENT-EXTENSION-REQUEST
// ---------------------------------------------------------------------------

async function zoneOwner(zoneId: number): Promise<{ owner: number; name: string; driver: string } | null> {
  const r = await pool.query(
    `SELECT z.owner_user_id, z.zone_name, u.full_name FROM driver_zones z JOIN users u ON u.id = z.owner_user_id WHERE z.id = $1`,
    [zoneId]
  );
  const row = r.rows[0];
  return row ? { owner: Number(row.owner_user_id), name: String(row.zone_name), driver: String(row.full_name ?? "") } : null;
}

async function zoneCells(zoneIds: number[]): Promise<Map<number, string[]>> {
  const rows = await pool.query(`SELECT id, h3_cells FROM driver_zones WHERE id = ANY($1::int[])`, [zoneIds]);
  const cells = new Map<number, string[]>();
  for (const r of rows.rows) {
    const raw = r.h3_cells;
    cells.set(Number(r.id), Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? JSON.parse(raw) : []);
  }
  return cells;
}

function centreOf(cells: string[]): { lat: number; lng: number } | null {
  if (!cells.length) return null;
  const sample = cells.length > 400 ? cells.filter((_, i) => i % Math.ceil(cells.length / 400) === 0) : cells;
  let lat = 0;
  let lng = 0;
  for (const c of sample) {
    const [a, b] = cellToLatLng(c);
    lat += a;
    lng += b;
  }
  return { lat: lat / sample.length, lng: lng / sample.length };
}

/** The cell of `zoneId` nearest to the centre of `towardZoneId`: where the package is handed over. */
async function nearestCell(zoneId: number, towardZoneId: number): Promise<{ cell: string; lat: number; lng: number; km: number } | null> {
  const cells = await zoneCells([zoneId, towardZoneId]);
  const own = cells.get(zoneId) ?? [];
  const centre = centreOf(cells.get(towardZoneId) ?? []);
  if (!own.length || !centre) return null;
  const { lat, lng } = centre;
  let best: { cell: string; lat: number; lng: number; km: number } | null = null;
  for (const c of own) {
    const [a, b] = cellToLatLng(c);
    const km = haversineKm(a, b, lat, lng);
    if (!best || km < best.km) best = { cell: c, lat: a, lng: b, km };
  }
  return best;
}

interface NewExtension {
  side: ExtensionSide;
  zoneId: number;
  km: number | null;
  /** Beside a gap: the zone beyond it. */
  targetZoneId?: number;
  /** An address no zone covers: where it is. */
  address?: { lat: number; lng: number };
}

async function createExtensionRequest(order: OrderResponse, ask: NewExtension): Promise<{ id: number; driver: string } | null> {
  const owner = await zoneOwner(ask.zoneId);
  if (!owner || !(await isDriverApproved(owner.owner)) || (await isPayoutBlocked(owner.owner))) return null;
  let meetAt: { cell: string; lat: number; lng: number } | null;
  let body: string;
  if (ask.address) {
    const { lat, lng } = ask.address;
    meetAt = { cell: latLngToCell(lat, lng, ORDER_H3_RESOLUTION), lat, lng };
    body =
      ask.side === "pickup"
        ? `The pickup for order #${order.id} is ${ask.km ?? "?"} km outside your zone ${owner.name}. Can you collect the package there for an extra fee?`
        : `The buyer of order #${order.id} is ${ask.km ?? "?"} km outside your zone ${owner.name}. Can you deliver there for an extra fee?`;
  } else {
    const target = ask.targetZoneId ? await zoneOwner(ask.targetZoneId) : null;
    if (!ask.targetZoneId || !target) return null;
    // The extending driver carries the package into the other zone and hands it over there.
    meetAt = await nearestCell(ask.targetZoneId, ask.zoneId);
    body = `Order #${order.id} has a ${ask.km ?? "?"} km gap next to your zone ${owner.name}. Can you carry it to ${target.driver}'s zone for an extra fee?`;
  }
  if (!meetAt) return null;
  const settings = await getMdtmsSettings();
  const inserted = await pool.query(
    `INSERT INTO segment_extension_requests
       (order_id, driver_id, zone_id, target_zone_id, side, gap_km, handoff_cell, handoff_lat, handoff_lng, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW() + make_interval(mins => $10))
     RETURNING id`,
    [order.id, owner.owner, ask.zoneId, ask.targetZoneId ?? null, ask.side, ask.km, meetAt.cell, meetAt.lat, meetAt.lng, settings.response_timeout_minutes]
  );
  const id = Number(inserted.rows[0].id);
  await notifyUsers({
    user_ids: [owner.owner],
    order_id: order.id,
    type: "quote_request",
    title: `Extension request #${id}`,
    body,
    link: "/inbox?tab=extension",
  });
  return { id, driver: owner.driver };
}

export interface ExtensionAsk {
  status: "asked" | "waiting" | "exhausted" | "none";
  request_id: number | null;
  /** The driver asked, or both when each goes to one end. */
  driver_name: string | null;
  /** Who was asked to do what, or why nobody was, in words for the seller. */
  message: string;
}

interface EarlierExtension {
  id: number;
  side: ExtensionSide;
  status: InboxExtensionRequest["status"];
  driver_id: number;
  driver: string;
  zone_id: number;
  target_zone_id: number | null;
  km: number | null;
}

async function earlierExtensions(orderId: number): Promise<EarlierExtension[]> {
  const result = await pool.query(
    `SELECT e.*, u.full_name FROM segment_extension_requests e JOIN users u ON u.id = e.driver_id
     WHERE e.order_id = $1 ORDER BY e.id`,
    [orderId]
  );
  return result.rows.map((r) => ({
    id: Number(r.id),
    side: r.side,
    status: r.status,
    driver_id: Number(r.driver_id),
    driver: String(r.full_name ?? "A driver"),
    zone_id: Number(r.zone_id),
    target_zone_id: r.target_zone_id == null ? null : Number(r.target_zone_id),
    km: r.gap_km == null ? null : Number(r.gap_km),
  }));
}

function askedText(side: ExtensionSide, driver: string, km: number | null): string {
  const far = km == null ? "" : `${km} km `;
  if (side === "pickup") return `${driver} was asked to collect the package ${far}outside their zone.`;
  if (side === "dropoff") return `${driver} was asked to deliver to the buyer ${far}outside their zone.`;
  return `${driver} was asked to cover the ${far}gap next to their zone.`;
}

function nobodyAsked(status: "exhausted" | "none", message: string): ExtensionAsk {
  return { status, request_id: null, driver_name: null, message };
}

/** No zone covers the pickup, the drop-off or either: ask the best driver for each end that is open. */
async function askForOpenEnds(order: OrderResponse, earlier: EarlierExtension[]): Promise<ExtensionAsk> {
  const turnedDown = await excludedDrivers(order.id);
  const askedFor = (end: OrderEnd) => earlier.filter((e) => e.side === end);
  const soFar = (end: OrderEnd) => ({
    askedZoneId: askedFor(end).find((e) => e.status === "pending")?.zone_id ?? null,
    // A request that was cancelled had no answer, so that driver can be asked again.
    saidNo: new Set([
      ...turnedDown,
      ...askedFor(end).filter((e) => e.status !== "pending" && e.status !== "cancelled").map((e) => e.driver_id),
    ]),
  });
  const ends = await openEndsOfOrder(order, { pickup: soFar("pickup"), dropoff: soFar("dropoff") });

  const stuck = ends.filter((e) => !e.waiting && !e.ask);
  if (stuck.length > 0) {
    // No route is possible without this end, so a driver asked for the other end need not answer.
    await pool.query(
      `UPDATE segment_extension_requests SET status = 'cancelled', responded_at = NOW() WHERE order_id = $1 AND status = 'pending'`,
      [order.id]
    );
    const why = stuck.map(({ end }) => {
      const near = `within ${EXTENSION_RADIUS_KM} km of ${end === "pickup" ? "the pickup" : "the drop-off"}`;
      return askedFor(end).length > 0
        ? `Every driver ${near} said no or did not answer.`
        : `No driver ${near} can take this order, so nobody was asked.`;
    });
    return nobodyAsked(stuck.some(({ end }) => askedFor(end).length > 0) ? "exhausted" : "none", why.join(" "));
  }

  const asked: { id: number; driver: string; text: string }[] = [];
  let anyNew = false;
  for (const { end, lat, lng, ask } of ends) {
    const open = askedFor(end).find((e) => e.status === "pending");
    if (open) {
      asked.push({ id: open.id, driver: open.driver, text: askedText(end, open.driver, open.km) });
    } else if (ask) {
      const made = await createExtensionRequest(order, { side: end, zoneId: ask.zone_id, km: ask.km, address: { lat, lng } });
      if (!made) continue;
      asked.push({ ...made, text: askedText(end, made.driver, ask.km) });
      anyNew = true;
    }
  }
  if (asked.length === 0) return nobodyAsked("none", "No driver is close enough to ask.");
  return {
    status: anyNew ? "asked" : "waiting",
    request_id: asked[0].id,
    driver_name: joinNames(asked.map((a) => a.driver)),
    message: asked.map((a) => a.text).join(" "),
  };
}

/** Zones cover both ends but do not meet: ask the driver before the gap, then the one after it. */
async function askBesideGap(order: OrderResponse, gap: OrderDraftGap | null, earlier: EarlierExtension[]): Promise<ExtensionAsk> {
  const open = earlier.find((e) => e.status === "pending");
  if (open) {
    return { status: "waiting", request_id: open.id, driver_name: open.driver, message: askedText(open.side, open.driver, open.km) };
  }
  const before = gap?.pickup_frontier_zone_id;
  const after = gap?.destination_frontier_zone_id;
  if (!gap || !before || !after) return nobodyAsked("none", "No driver is close enough to ask.");
  const pair = [before, after];
  const answered = (side: ExtensionSide) =>
    earlier.some((e) => e.side === side && pair.includes(e.zone_id) && e.target_zone_id != null && pair.includes(e.target_zone_id));
  const side = !answered("before") ? "before" : !answered("after") ? "after" : null;
  if (!side) return nobodyAsked("exhausted", "The drivers on both sides of the gap said no or did not answer.");
  const [zoneId, targetZoneId] = side === "before" ? [before, after] : [after, before];
  const made = await createExtensionRequest(order, { side, zoneId, targetZoneId, km: gap.distance_km });
  if (!made) return nobodyAsked("none", "No driver is close enough to ask.");
  return { status: "asked", request_id: made.id, driver_name: made.driver, message: askedText(side, made.driver, gap.distance_km) };
}

/**
 * No route reaches the buyer: ask the drivers who could complete one. Called
 * from Find routes when the search comes back empty, and again after each
 * answer. Null when a route reaches the buyer after all.
 */
export async function askForExtension(orderId: number, ctx: OrderContext): Promise<ExtensionAsk | null> {
  const order = await getOrderById(orderId, ctx);
  if (!order) throw new OrderError("Order not found", 404);
  let preview;
  try {
    preview = await previewOrderZoneConnectionsForOrder(orderId, ctx);
  } catch {
    return nobodyAsked("none", "No driver is close enough to ask.");
  }
  if (preview.is_connected_to_destination) return null;
  const earlier = await earlierExtensions(orderId);
  const openEnd = preview.pickup_zones.length === 0 || preview.destination_zones.length === 0;
  const ask = openEnd ? await askForOpenEnds(order, earlier) : await askBesideGap(order, preview.gap, earlier);
  return preview.approval_note ? { ...ask, message: `${ask.message} ${preview.approval_note}` } : ask;
}

/** Everyone who could complete the route was asked: tell the seller why, and the buyer. */
async function tellNobodyIsLeft(order: OrderResponse, why: string): Promise<void> {
  await notifyUsers({
    user_ids: [order.sender_user_id],
    order_id: order.id,
    type: "segment_rejected",
    title: `No driver can complete the route for order #${order.id}`,
    body: `${why} Search again later or cancel the order.`,
    link: `/routes?orderId=${order.id}`,
  });
  await notifyUsers({
    user_ids: [order.receiver_user_id],
    order_id: order.id,
    type: "segment_rejected",
    title: `No drivers reach you yet for order #${order.id}`,
    body: "No driver route reaches your address right now. The seller may cancel or try again later.",
    link: `/purchases/${order.id}`,
  });
}

/** A driver said no or did not answer: ask the next one, or say that nobody is left. */
async function afterExtensionDeclined(orderId: number, why: string): Promise<void> {
  const order = await getOrderById(orderId, SYSTEM);
  if (!order || CLOSED.has(order.tracking_status)) return;
  const next = await askForExtension(orderId, { userId: order.sender_user_id, role: "sender" });
  if (!next || next.status === "asked" || next.status === "waiting") return;
  await tellNobodyIsLeft(order, `${why} ${next.message}`);
}

const EXTENSION_WORK: Record<ExtensionSide, string> = {
  before: "cover the gap",
  after: "cover the gap",
  pickup: "collect the package outside their zone",
  dropoff: "deliver outside their zone",
};

export async function respondToExtension(
  extensionId: number,
  driverId: number,
  input: { accept: boolean; extra_fee?: number; extra_minutes?: number }
): Promise<InboxExtensionRequest> {
  const row = (await pool.query(`SELECT * FROM segment_extension_requests WHERE id = $1`, [extensionId])).rows[0];
  if (!row) throw new InboxError("Request not found", 404);
  if (Number(row.driver_id) !== driverId) throw new InboxError("This request is for another driver", 403);
  if (row.status !== "pending") throw new InboxError("This request was already answered", 409);
  if (new Date(row.expires_at).getTime() < Date.now()) throw new InboxError("This request has expired", 409);
  const order = await getOrderById(Number(row.order_id), SYSTEM);
  if (!order || CLOSED.has(order.tracking_status)) throw new InboxError("This order is closed", 409);
  const side = String(row.side) as ExtensionSide;
  const driver = (await zoneOwner(Number(row.zone_id)))?.driver || "A driver";

  if (!input.accept) {
    await pool.query(`UPDATE segment_extension_requests SET status = 'declined', responded_at = NOW() WHERE id = $1`, [extensionId]);
    await afterExtensionDeclined(order.id, `${driver} declined to ${EXTENSION_WORK[side]}.`);
  } else {
    const notApproved = await driverApprovalBlock(driverId);
    if (notApproved) throw new InboxError(notApproved, 409);
    if (await isPayoutBlocked(driverId)) {
      throw new InboxError("Register for payouts before you accept a delivery. Open Payouts in the menu.", 409);
    }
    const fee = Number(input.extra_fee ?? 0);
    const minutes = Math.round(Number(input.extra_minutes ?? 0));
    if (!Number.isFinite(fee) || fee < 0) throw new InboxError("Enter the extra fee (0 or more)", 422);
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 24 * 60) throw new InboxError("Enter the extra time in minutes", 422);
    await pool.query(
      `UPDATE segment_extension_requests
       SET status = 'accepted', extra_fee = $2, extra_minutes = $3, responded_at = NOW() WHERE id = $1`,
      [extensionId, fee, minutes]
    );
    // An address counts as served from the accepted request itself; a gap needs a link for this order.
    if (row.target_zone_id != null) {
      await pool.query(
        `INSERT INTO order_zone_links (order_id, extension_request_id, zone_a_id, zone_b_id, transfer_cells)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [row.order_id, extensionId, row.zone_id, row.target_zone_id, JSON.stringify([row.handoff_cell])]
      );
    }
    // The extra fee is part of the driver's price on each route that needs them outside their zone.
    const seller: OrderContext = { userId: order.sender_user_id, role: "sender" };
    const comparison = await recalculateRouteCostsForOrder(order.id, seller);
    const agreed = `${driver} will ${EXTENSION_WORK[side]} for ${money(fee)} extra (+${minutes} min).`;
    const next = comparison.routes.length > 0 ? null : await askForExtension(order.id, seller);
    if (next && next.status !== "asked" && next.status !== "waiting") {
      await tellNobodyIsLeft(order, `${agreed} But the route is still not complete. ${next.message}`);
    } else {
      await notifyUsers({
        user_ids: [order.sender_user_id],
        order_id: order.id,
        type: next ? "general" : "confirmation_request",
        title: next ? `${driver} said yes on order #${order.id}` : `A route now reaches the buyer on order #${order.id}`,
        body: next ? `${agreed} The route is not complete yet. ${next.message}` : `${agreed} Choose it on the Routes page.`,
        link: `/routes?orderId=${order.id}`,
      });
    }
  }
  const inbox = await listDriverInbox(driverId);
  const updated = inbox.extension_requests.find((e) => e.id === extensionId);
  if (!updated) throw new InboxError("Request not found", 404);
  return updated;
}

// ---------------------------------------------------------------------------
// Segment view (driver) and the seller's view of driver answers
// ---------------------------------------------------------------------------

export interface PitstopOption {
  id: number;
  name: string;
  company_name: string;
  address: string;
  temperature: string;
  distance_km: number | null;
}

/** A Pit-Stop booked for one of the driver's hand-overs (see pitstopBooking.service). */
export interface DriverHandoverBooking {
  id: number;
  status: "reserved" | "dropped_off" | "stored" | "released" | "not_needed" | "cancelled";
  package_number: string;
  pitstop_name: string;
  pitstop_address: string;
  other_driver: string;
  expected_at: string | null;
  dropped_at: string | null;
  stored_at: string | null;
  released_at: string | null;
  problem: string | null;
}

async function loadHandoverBookings(
  routeId: number,
  segmentIndex: number,
  driverId: number
): Promise<{ giving: DriverHandoverBooking | null; taking: DriverHandoverBooking | null }> {
  const result = await pool.query(
    `SELECT b.*, s.name AS pitstop_name, s.address AS pitstop_address,
            fd.full_name AS from_name, td.full_name AS to_name
     FROM pitstop_bookings b
     JOIN pitstop_storages s ON s.id = b.storage_id
     JOIN users fd ON fd.id = b.from_driver_id
     JOIN users td ON td.id = b.to_driver_id
     WHERE b.route_id = $1 AND b.handover_index IN ($2, $2 - 1)`,
    [routeId, segmentIndex]
  );
  const shape = (r: Record<string, unknown>, other: string): DriverHandoverBooking => ({
    id: Number(r.id),
    status: String(r.status) as DriverHandoverBooking["status"],
    package_number: String(r.package_number),
    pitstop_name: String(r.pitstop_name ?? ""),
    pitstop_address: String(r.pitstop_address ?? ""),
    other_driver: other,
    expected_at: r.expected_at ? new Date(String(r.expected_at)).toISOString() : null,
    dropped_at: r.dropped_at ? new Date(String(r.dropped_at)).toISOString() : null,
    stored_at: r.stored_at ? new Date(String(r.stored_at)).toISOString() : null,
    released_at: r.released_at ? new Date(String(r.released_at)).toISOString() : null,
    problem: r.problem == null ? null : String(r.problem),
  });
  const giving = result.rows.find((r) => Number(r.handover_index) === segmentIndex && Number(r.from_driver_id) === driverId);
  const taking = result.rows.find((r) => Number(r.handover_index) === segmentIndex - 1 && Number(r.to_driver_id) === driverId);
  return {
    giving: giving ? shape(giving, String(giving.to_name ?? "")) : null,
    taking: taking ? shape(taking, String(taking.from_name ?? "")) : null,
  };
}

export interface DriverSegmentView {
  number: string;
  segment_id: number;
  route_id: number;
  order_id: number;
  segment_index: number;
  segment_count: number;
  from_label: string;
  to_label: string;
  distance_km: number | null;
  time_hours: number | null;
  fee: number | null;
  minimum_fee: number | null;
  currency: string;
  cost_status: string;
  confirmation_status: "pending" | "accepted" | "rejected" | null;
  is_current_selection: boolean;
  expires_at: string | null;
  can_change: boolean;
  order: {
    product_name: string | null;
    quantity: number | null;
    unit: string | null;
    temperature: string | null;
    delivery_date: string | null;
    delivery_slot: string | null;
    package_weight_lbs: number | null;
    package_dimensions_in: string | null;
    tracking_status: string;
  };
  slot_window: { start: string; end: string };
  pickup_at: string | null;
  handover_at: string | null;
  pitstop: { id: number; name: string; address: string } | null;
  pitstop_options: PitstopOption[];
  /** not_started, picked_up or in_transit once the route is confirmed. */
  leg_status: string | null;
  /** Only on an order paid by card inside MDTMS. */
  card: DriverCard | null;
  /** The Pit-Stop booked where this driver hands over (giving) or collects (taking). */
  handover_bookings: { giving: DriverHandoverBooking | null; taking: DriverHandoverBooking | null };
  legs: {
    segment_index: number;
    driver_name: string;
    from_label: string;
    to_label: string;
    pickup_at: string;
    handover_at: string;
    is_mine: boolean;
  }[];
  changes: SegmentChange[];
}

export async function getDriverSegmentView(segmentId: number, driverId: number): Promise<DriverSegmentView> {
  const seg = await loadDriverSegment(segmentId, driverId, { allowClosed: true });
  const routeId = Number(seg.route_id);
  const orderId = Number(seg.order_id);
  const [settings, conf, selection, plan, briefs, changes, order, bookings] = await Promise.all([
    getMdtmsSettings(),
    pool.query(
      `SELECT c.status, c.leg_status, rcr.sent_at FROM segment_confirmations c
       LEFT JOIN route_confirmation_requests rcr ON rcr.segment_id = c.segment_id
       WHERE c.segment_id = $1`,
      [segmentId]
    ),
    pool.query(
      `SELECT 1 FROM route_selections WHERE order_id = $1 AND selected_route_id = $2 AND status <> 'rejected'`,
      [orderId, routeId]
    ),
    planRoute(routeId),
    loadOrderBriefs([orderId]),
    loadChanges(`c.segment_id = $1`, [segmentId]),
    getOrderById(orderId, SYSTEM),
    loadHandoverBookings(routeId, Number(seg.segment_index), driverId),
  ]);
  const brief = briefs.get(orderId)!;
  const confirmation = conf.rows[0] ?? null;
  const status = confirmation ? (String(confirmation.status) as DriverSegmentView["confirmation_status"]) : null;
  const isCurrent = (selection.rowCount ?? 0) > 0;
  const sentAt = confirmation?.sent_at ? new Date(confirmation.sent_at) : null;
  const zoneId = pricedZoneIdForSegment(seg);
  const minimum = zoneId == null ? null : await zoneMinimumFee(zoneId);
  const window = await slotWindow(seg);
  const mine = plan.legs.find((l) => l.segment_id === segmentId) ?? null;

  let options: PitstopOption[] = [];
  if (zoneId != null) {
    const centre = centreOf((await zoneCells([zoneId])).get(zoneId) ?? []);
    const temp = String(seg.temperature ?? "normal");
    const found = await searchApprovedStorages({
      lat: centre?.lat,
      lng: centre?.lng,
      radius_km: centre ? 150 : undefined,
      temperature: temp === "chilled" || temp === "frozen" ? (temp as "chilled" | "frozen") : undefined,
      limit: 12,
    });
    options = found.map((p) => ({
      id: p.id,
      name: p.name,
      company_name: p.company_name,
      address: p.address,
      temperature: p.temperature,
      distance_km: p.distance_km ?? null,
    }));
  }

  const legStatus = status === "accepted" && confirmation?.leg_status ? String(confirmation.leg_status) : null;
  const isLast = plan.legs.every((l) => l.segment_index <= Number(seg.segment_index));
  return {
    number: `${orderId}-${Number(seg.segment_index) + 1}`,
    segment_id: segmentId,
    route_id: routeId,
    order_id: orderId,
    segment_index: Number(seg.segment_index),
    segment_count: plan.legs.length,
    from_label: mine?.from_label ?? String(seg.from_node_id),
    to_label: mine?.to_label ?? String(seg.to_node_id),
    distance_km: seg.distance_km == null ? null : Number(seg.distance_km),
    time_hours: seg.time_hours == null ? null : Number(seg.time_hours),
    fee: seg.final_cost == null ? null : Number(seg.final_cost),
    minimum_fee: minimum,
    currency: String(seg.currency ?? "USD"),
    cost_status: String(seg.cost_status),
    confirmation_status: status,
    is_current_selection: isCurrent,
    expires_at:
      status === "pending" && isCurrent && sentAt
        ? new Date(sentAt.getTime() + settings.response_timeout_minutes * 60_000).toISOString()
        : null,
    can_change: status === "pending" && isCurrent && !CLOSED.has(brief.tracking_status),
    order: {
      product_name: brief.product_name,
      quantity: brief.quantity,
      unit: brief.unit,
      temperature: brief.temperature,
      delivery_date: brief.delivery_date,
      delivery_slot: brief.delivery_slot,
      package_weight_lbs: order?.weight_lbs ?? null,
      package_dimensions_in:
        order?.package_length != null && order.package_width != null && order.package_height != null
          ? sizeInches(order.package_length, order.package_width, order.package_height)
          : null,
      tracking_status: brief.tracking_status,
    },
    slot_window: { start: window.start.toISOString(), end: window.end.toISOString() },
    pickup_at: mine ? mine.pickup_at.toISOString() : null,
    handover_at: mine ? mine.handover_at.toISOString() : null,
    pitstop: mine?.pitstop ?? null,
    pitstop_options: options,
    leg_status: legStatus,
    card: order
      ? driverCard({
          card_payment: order.card_payment,
          payment_status: order.payment_status,
          tracking_status: brief.tracking_status,
          leg_status: legStatus,
          current_route: isCurrent,
          last_leg: isLast,
        })
      : null,
    handover_bookings: bookings,
    legs: plan.legs.map((l) => ({
      segment_index: l.segment_index,
      driver_name: l.driver_id === driverId ? "You" : l.driver_name,
      from_label: l.from_label,
      to_label: l.to_label,
      pickup_at: l.pickup_at.toISOString(),
      handover_at: l.handover_at.toISOString(),
      is_mine: l.driver_id === driverId,
    })),
    changes,
  };
}

export interface OrderDriverActivity {
  changes: SegmentChange[];
  declines: { driver_id: number; driver_name: string; kind: "price" | "route" | "timeout"; reason: string | null; created_at: string }[];
  extensions: {
    id: number;
    driver_name: string;
    zone_name: string;
    side: ExtensionSide;
    /** The gap, or how far the address is outside their zone. */
    gap_km: number | null;
    status: string;
    extra_fee: number | null;
    extra_minutes: number | null;
    expires_at: string;
    created_at: string;
  }[];
}

/** What drivers said about an order: change asks, refusals and requests to leave their zone (seller and admin). */
export async function getOrderDriverActivity(orderId: number, ctx: OrderContext): Promise<OrderDriverActivity> {
  const changes = await listOrderChanges(orderId, ctx);
  const [declines, extensions] = await Promise.all([
    pool.query(
      `SELECT d.*, u.full_name FROM order_driver_declines d JOIN users u ON u.id = d.driver_id
       WHERE d.order_id = $1 ORDER BY d.created_at DESC`,
      [orderId]
    ),
    pool.query(
      `SELECT e.*, u.full_name, z.zone_name FROM segment_extension_requests e
       JOIN users u ON u.id = e.driver_id JOIN driver_zones z ON z.id = e.zone_id
       WHERE e.order_id = $1 ORDER BY e.created_at DESC`,
      [orderId]
    ),
  ]);
  return {
    changes,
    declines: declines.rows.map((r) => ({
      driver_id: Number(r.driver_id),
      driver_name: String(r.full_name ?? ""),
      kind: r.kind,
      reason: r.reason == null ? null : String(r.reason),
      created_at: new Date(r.created_at).toISOString(),
    })),
    extensions: extensions.rows.map((r) => ({
      id: Number(r.id),
      driver_name: String(r.full_name ?? ""),
      zone_name: String(r.zone_name ?? ""),
      side: r.side,
      gap_km: r.gap_km == null ? null : Number(r.gap_km),
      status: String(r.status),
      extra_fee: r.extra_fee == null ? null : Number(r.extra_fee),
      extra_minutes: r.extra_minutes == null ? null : Number(r.extra_minutes),
      expires_at: new Date(r.expires_at).toISOString(),
      created_at: new Date(r.created_at).toISOString(),
    })),
  };
}

// ---------------------------------------------------------------------------
// SHIPMENT- and TRANSFER-NOTIFICATIONS
// ---------------------------------------------------------------------------

interface LegPlan {
  segment_id: number;
  segment_index: number;
  driver_id: number;
  driver_name: string;
  from_label: string;
  to_label: string;
  pickup_at: Date;
  handover_at: Date;
  fee: number | null;
  pitstop: { id: number; name: string; address: string } | null;
}

/** When each driver picks up and hands over, from the route time, pickup-ready time and leg times. */
export async function planRoute(routeId: number): Promise<{ order_id: number; legs: LegPlan[] }> {
  const summary = await getRouteCostSummary(routeId, SYSTEM);
  const meta = await pool.query(
    `SELECT r.order_id, r.zone_ids, o.route_schedule_at, o.pickup_ready_at
     FROM order_routes r JOIN orders o ON o.id = r.order_id WHERE r.id = $1`,
    [routeId]
  );
  const m = meta.rows[0];
  const zoneIds: number[] = (Array.isArray(m.zone_ids) ? m.zone_ids : JSON.parse(String(m.zone_ids ?? "[]"))).map(Number);
  const confs = await pool.query(
    `SELECT c.segment_id, c.planned_pickup_at, c.pitstop_storage_id, s.name, s.address
     FROM segment_confirmations c LEFT JOIN pitstop_storages s ON s.id = c.pitstop_storage_id
     WHERE c.route_id = $1`,
    [routeId]
  );
  const conf = new Map(confs.rows.map((r) => [Number(r.segment_id), r]));
  const defaults = await resolveHandoverPitstops(zoneIds);
  let clock = new Date(
    Math.max(
      m.route_schedule_at ? new Date(m.route_schedule_at).getTime() : Date.now(),
      m.pickup_ready_at ? new Date(m.pickup_ready_at).getTime() : 0
    )
  );
  const legs: LegPlan[] = [];
  const segments = [...summary.segments].sort((a, b) => a.segment_index - b.segment_index);
  for (const seg of segments) {
    const c = conf.get(seg.segment_id);
    const planned = c?.planned_pickup_at ? new Date(c.planned_pickup_at) : null;
    const pickup = planned && planned > clock ? planned : clock;
    const hours = seg.time_hours != null && seg.time_hours > 0 ? seg.time_hours : DEFAULT_LEG_HOURS;
    const handover = new Date(pickup.getTime() + hours * 3_600_000);
    const fallback = defaults[seg.segment_index] ?? null;
    legs.push({
      segment_id: seg.segment_id,
      segment_index: seg.segment_index,
      driver_id: seg.transporter_id,
      driver_name: seg.transporter_name,
      from_label: seg.from_label,
      to_label: seg.to_label,
      pickup_at: pickup,
      handover_at: handover,
      fee: seg.final_cost,
      pitstop: c?.pitstop_storage_id
        ? { id: Number(c.pitstop_storage_id), name: String(c.name), address: String(c.address ?? "") }
        : fallback
          ? { id: fallback.id, name: fallback.name, address: fallback.address }
          : null,
    });
    clock = handover;
  }
  return { order_id: Number(m.order_id), legs };
}

async function addMessage(input: {
  driver_id: number;
  kind: "shipment" | "transfer";
  order_id: number;
  route_id: number;
  segment_index: number;
  title: string;
  body: string;
  data: Record<string, unknown>;
  dedupe_key: string;
}): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO driver_messages (driver_id, kind, order_id, route_id, segment_index, title, body, data, dedupe_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
     ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
    [
      input.driver_id,
      input.kind,
      input.order_id,
      input.route_id,
      input.segment_index,
      input.title,
      input.body,
      JSON.stringify(input.data),
      input.dedupe_key,
    ]
  );
  if (!result.rowCount) return false;
  await createUserNotification({
    user_id: input.driver_id,
    order_id: input.order_id,
    type: input.kind === "shipment" ? "route_confirmed" : "pickup_ready",
    title: input.title,
    body: input.body,
    link: `/inbox?tab=${input.kind}`,
  });
  return true;
}

/** "You won this shipment": one message per driver once every segment is confirmed. */
export async function createShipmentMessages(routeId: number): Promise<number> {
  const { order_id, legs } = await planRoute(routeId);
  let sent = 0;
  for (const leg of legs) {
    const next = legs[leg.segment_index + 1];
    const handTo = next ? `hand it to ${next.driver_name} at ${leg.to_label}` : `deliver it to the buyer at ${leg.to_label}`;
    const ok = await addMessage({
      driver_id: leg.driver_id,
      kind: "shipment",
      order_id,
      route_id: routeId,
      segment_index: leg.segment_index,
      title: `You won shipment #${order_id}`,
      body: `Segment ${leg.segment_index + 1}: pick up at ${leg.from_label} around ${timeText(leg.pickup_at)}, then ${handTo} around ${timeText(leg.handover_at)}. Fee ${money(leg.fee)}.${
        leg.pitstop && next ? ` If ${next.driver_name} is late, leave it at ${leg.pitstop.name}.` : ""
      }`,
      data: {
        segment_id: leg.segment_id,
        pickup_at: leg.pickup_at.toISOString(),
        handover_at: leg.handover_at.toISOString(),
        from_label: leg.from_label,
        to_label: leg.to_label,
        fee: leg.fee,
        pitstop: leg.pitstop,
        next_driver: next?.driver_name ?? null,
      },
      dedupe_key: `shipment:${routeId}:${leg.segment_index}`,
    });
    if (ok) sent += 1;
  }
  return sent;
}

/** A package left at a Pit-Stop: tell the next driver (called by the Pit-Stop check-in). */
export async function sendPitstopTransferMessage(input: {
  driver_id: number;
  order_id: number;
  route_id: number;
  segment_index: number;
  pitstop_name: string;
  pitstop_address: string;
  release_code: string;
  segment_id?: number | null;
  booking_id?: number | null;
  package_number?: string | null;
  /** A replacement for an earlier code. */
  resent?: boolean;
}): Promise<void> {
  await addMessage({
    driver_id: input.driver_id,
    kind: "transfer",
    order_id: input.order_id,
    route_id: input.route_id,
    segment_index: input.segment_index,
    title: input.resent
      ? `New release code for order #${input.order_id}`
      : `Order #${input.order_id} is waiting at ${input.pitstop_name}`,
    body: `Collect ${input.package_number ?? "it"} at ${input.pitstop_name}${input.pitstop_address ? `, ${input.pitstop_address}` : ""}. Give the release code ${input.release_code} to the Pit-Stop.${
      input.resent ? " Earlier codes no longer work." : ""
    }`,
    data: {
      pitstop_name: input.pitstop_name,
      pitstop_address: input.pitstop_address,
      release_code: input.release_code,
      segment_id: input.segment_id ?? null,
      booking_id: input.booking_id ?? null,
      package_number: input.package_number ?? null,
    },
    dedupe_key: `pitstop:${input.route_id}:${input.segment_index}:${input.release_code}`,
  });
}

// ---------------------------------------------------------------------------
// Sweep: expired requests and upcoming hand-offs
// ---------------------------------------------------------------------------

export interface SweepResult {
  expired_confirmations: number;
  expired_extensions: number;
  transfer_messages: number;
}

export async function sweepDriverRequests(now: Date = new Date()): Promise<SweepResult> {
  const settings = await getMdtmsSettings();
  const out: SweepResult = { expired_confirmations: 0, expired_extensions: 0, transfer_messages: 0 };

  // 1. Route requests nobody answered in time (not while the seller is deciding on a change).
  const stale = await pool.query(
    `SELECT rcr.segment_id, rcr.transporter_id, r.order_id, u.full_name
     FROM route_confirmation_requests rcr
     JOIN segment_confirmations c ON c.segment_id = rcr.segment_id AND c.status = 'pending'
     JOIN order_routes r ON r.id = rcr.route_id
     JOIN orders o ON o.id = r.order_id
     JOIN users u ON u.id = rcr.transporter_id
     WHERE rcr.status = 'sent'
       AND rcr.sent_at < $1::timestamptz - make_interval(mins => $2)
       AND o.tracking_status NOT IN ('CANCELLED', 'REJECTED', 'DELIVERED')
       AND NOT EXISTS (SELECT 1 FROM segment_change_requests x WHERE x.segment_id = rcr.segment_id AND x.status = 'pending')
     ORDER BY rcr.sent_at`,
    [now, settings.response_timeout_minutes]
  );
  const ordersToReroute = new Map<number, string>();
  for (const row of stale.rows) {
    const segmentId = Number(row.segment_id);
    const driverId = Number(row.transporter_id);
    const still = await pendingConfirmation(segmentId);
    if (!still || still.status !== "pending") continue;
    await rejectSegment(segmentId, driverId, `No answer within ${settings.response_timeout_minutes} minutes`, {
      userId: driverId,
      role: "admin",
    });
    await pool.query(`UPDATE route_confirmation_requests SET status = 'expired' WHERE segment_id = $1`, [segmentId]);
    await recordDriverDecline(Number(row.order_id), driverId, "timeout", "No answer in time");
    await createUserNotification({
      user_id: driverId,
      order_id: Number(row.order_id),
      type: "segment_rejected",
      title: `Request on order #${row.order_id} expired`,
      body: `You did not answer within ${settings.response_timeout_minutes} minutes, so the order went to other drivers.`,
      link: "/inbox",
    });
    ordersToReroute.set(Number(row.order_id), `${row.full_name} did not answer in time.`);
    out.expired_confirmations += 1;
  }
  for (const [orderId, why] of ordersToReroute) await offerNextRoute(orderId, why);

  // 2. Extension requests nobody answered.
  const lateExt = await pool.query(
    `UPDATE segment_extension_requests SET status = 'expired', responded_at = NOW()
     WHERE status = 'pending' AND expires_at < $1 RETURNING order_id`,
    [now]
  );
  out.expired_extensions += lateExt.rows.length;
  // Once per order: a driver for each end can run out of time together.
  for (const orderId of new Set(lateExt.rows.map((r) => Number(r.order_id)))) {
    await afterExtensionDeclined(orderId, "A driver did not answer the extension request in time.");
  }

  // 3. Hand-offs coming up on routes that are moving.
  const moving = await pool.query(
    `SELECT rs.selected_route_id
     FROM route_selections rs JOIN orders o ON o.id = rs.order_id
     WHERE rs.status = 'confirmed' AND o.pickup_ready_at IS NOT NULL
       AND o.tracking_status IN ('PICKUP_AVAILABLE', 'PICKED_UP', 'IN_TRANSIT', 'PAYMENT_DELIVERED')`
  );
  const noticeMs = settings.transfer_notice_minutes * 60_000;
  for (const row of moving.rows) {
    const routeId = Number(row.selected_route_id);
    const { order_id, legs } = await planRoute(routeId);
    for (let i = 0; i < legs.length - 1; i++) {
      const giver = legs[i];
      const taker = legs[i + 1];
      if (now.getTime() < giver.handover_at.getTime() - noticeMs) continue;
      const when = timeText(giver.handover_at);
      const where = giver.to_label;
      const data = { handover_at: giver.handover_at.toISOString(), place: where, pitstop: giver.pitstop };
      if (
        await addMessage({
          driver_id: giver.driver_id,
          kind: "transfer",
          order_id,
          route_id: routeId,
          segment_index: giver.segment_index,
          title: `Hand-off soon on order #${order_id}`,
          body: `Hand the package to ${taker.driver_name} at ${where} around ${when}.${giver.pitstop ? ` If they are late, leave it at ${giver.pitstop.name}.` : ""}`,
          data: { ...data, other_driver: taker.driver_name },
          dedupe_key: `transfer:${routeId}:${i}:give`,
        })
      )
        out.transfer_messages += 1;
      if (
        await addMessage({
          driver_id: taker.driver_id,
          kind: "transfer",
          order_id,
          route_id: routeId,
          segment_index: taker.segment_index,
          title: `Pick-up soon on order #${order_id}`,
          body: `${giver.driver_name} hands you the package at ${where} around ${when}.`,
          data: { ...data, other_driver: giver.driver_name },
          dedupe_key: `transfer:${routeId}:${i}:take`,
        })
      )
        out.transfer_messages += 1;
    }
  }
  return out;
}

let sweeper: NodeJS.Timeout | null = null;

/** Run the sweep every minute in the server process. */
export function startDriverRequestSweeper(intervalMs = 60_000): void {
  if (sweeper) return;
  let running = false;
  sweeper = setInterval(() => {
    if (running) return;
    running = true;
    sweepDriverRequests()
      .catch((err) => console.error("[driver-inbox] sweep failed:", err))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  sweeper.unref?.();
}

export { OrderError };
