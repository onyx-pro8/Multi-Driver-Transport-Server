import { pool } from "../database";
import type { TimeSlot } from "../models/mdtms.model";
import type { OrderResponse } from "../models/order.model";
import type { OrderRouteCostComparisonResponse } from "../models/routeCost.model";
import { unpaidCardReason } from "./cardPayment.service";
import { getMdtmsSettings } from "./mdtmsSettings.service";
import { notifyUsers } from "./notification.service";
import { OrderError, getOrderById, type OrderContext } from "./order.service";
import { getOrderRouteLockInfo } from "./orderRouteLock.service";
import { RouteCostError, compareOrderRoutes, recalculateRouteCostsForOrder, requestSegmentQuote } from "./routeCost.service";
import { askForExtension, type ExtensionAsk } from "./driverInbox.service";

/**
 * Seller steps on a buyer's order (Draft: Seller "Process Order").
 *
 *  - ROUTE-REQUEST: find driver routes for the order's size, weight,
 *    temperature and time slot, and ask drivers for a price where the
 *    system has none (SEGMENT-COST-REQUEST).
 *  - ROUTE-SELECTION and PICKUP-READY use the existing route confirmation
 *    and tracking steps.
 *  - Pick-up orders skip routes: the seller marks the item ready and the
 *    buyer collects it.
 */

/** Statuses where routes can still be searched and chosen. */
const ROUTE_STEP = new Set(["CONFIRMED", "ROUTES_IN_PROGRESS", "ROUTES_READY"]);

function assertSeller(order: OrderResponse, ctx: OrderContext): void {
  const ok = ctx.role === "admin" || (ctx.role === "sender" && order.sender_user_id === ctx.userId);
  if (!ok) throw new OrderError("Only the seller can do this", 403);
}

/**
 * When the shipment should run, from the buyer's delivery day and slot, as a
 * server-local time (zone hours are local). "Anytime" starts with the morning
 * slot. A time already past becomes now.
 */
export async function scheduleForDelivery(
  deliveryDate: string | null,
  slot: TimeSlot | string | null,
  now: Date = new Date()
): Promise<Date | null> {
  if (!deliveryDate) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(deliveryDate);
  if (!m) return null;
  const settings = await getMdtmsSettings();
  const key = slot === "noon" || slot === "evening" ? slot : "morning";
  const [hh, mm] = settings.slot_hours[key].start.split(":").map(Number);
  const at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hh, mm, 0, 0);
  return at.getTime() < now.getTime() ? now : at;
}

/** Set the route time for a delivery order that has a delivery day but no route time yet. */
export async function applyDeliverySchedule(order: OrderResponse): Promise<void> {
  if (order.shipping_method === "pickup" || order.route_schedule_at) return;
  const at = await scheduleForDelivery(order.delivery_date, order.delivery_slot);
  if (!at) return;
  await pool.query(`UPDATE orders SET route_schedule_at = $2, updated_at = NOW() WHERE id = $1`, [order.id, at]);
}

export interface RouteRequestResult {
  comparison: OrderRouteCostComparisonResponse;
  /** Drivers asked for a price because the system had none for their segment. */
  cost_requests_sent: number;
  /** Segments already waiting for a driver's price. */
  cost_requests_waiting: number;
  /** No route reaches the buyer: a driver next to the gap was asked to cover it. */
  extension: ExtensionAsk | null;
}

/** ROUTE-REQUEST: search routes again and ask drivers to price segments that have no price. */
export async function requestRoutes(orderId: number, ctx: OrderContext): Promise<RouteRequestResult> {
  const order = await getOrderById(orderId, ctx);
  if (!order) throw new OrderError("Order not found", 404);
  assertSeller(order, ctx);
  if (order.shipping_method === "pickup") {
    throw new OrderError("The buyer picks this order up, so it needs no drivers", 409);
  }
  if (!ROUTE_STEP.has(order.tracking_status)) {
    throw new OrderError(
      order.tracking_status === "AWAITING_CONNECT"
        ? "Accept the order before looking for routes"
        : "Routes can no longer be changed for this order",
      409
    );
  }
  const lock = await getOrderRouteLockInfo(order.id);
  if (lock.locked) {
    throw new OrderError("A route is already chosen and its drivers have been asked", 409);
  }

  // A route time in the past would hide zones that are open now.
  const due = await scheduleForDelivery(order.delivery_date, order.delivery_slot);
  const current = order.route_schedule_at ? new Date(order.route_schedule_at) : null;
  if (due && (!current || current.getTime() < Date.now())) {
    await pool.query(`UPDATE orders SET route_schedule_at = $2, updated_at = NOW() WHERE id = $1`, [order.id, due]);
  }

  let comparison = await recalculateRouteCostsForOrder(order.id, ctx);
  const routes = [
    ...comparison.routes,
    ...(comparison.payment_routes ?? []),
    ...(comparison.goods_routes ?? []),
  ];
  let sent = 0;
  const asked = new Set<number>();
  const declined = await declinedDriverIds(order.id);
  for (const route of routes) {
    for (const seg of route.segments) {
      if (seg.cost_status !== "missing" || asked.has(seg.segment_id)) continue;
      if (declined.has(seg.transporter_id)) continue;
      asked.add(seg.segment_id);
      try {
        await requestSegmentQuote(seg.segment_id, ctx);
        sent += 1;
      } catch (err) {
        // The same driver and zone on another route was already asked.
        if (!(err instanceof RouteCostError) || err.status !== 400) throw err;
      }
    }
  }
  if (sent > 0) comparison = await compareOrderRoutes(order.id, ctx);
  const waiting = new Set<number>();
  const quoting = new Set<number>();
  for (const route of [...comparison.routes, ...(comparison.payment_routes ?? []), ...(comparison.goods_routes ?? [])]) {
    for (const seg of route.segments) {
      if (seg.cost_status !== "requested" || declined.has(seg.transporter_id)) continue;
      waiting.add(seg.segment_id);
      quoting.add(seg.transporter_id);
    }
  }
  // Drivers who price each job themselves get "requested" segments straight
  // away; tell each of them once per order.
  sent += await tellDriversToQuote(order.id, [...quoting]);

  // Draft: no route reaches the buyer, so ask the driver before the gap (then
  // the one after it) to extend their segment.
  let extension: ExtensionAsk | null = null;
  if (routes.length === 0 && !comparison.is_pff_order) {
    extension = await askForExtension(order, ctx);
  }
  return { comparison, cost_requests_sent: sent, cost_requests_waiting: waiting.size, extension };
}

async function declinedDriverIds(orderId: number): Promise<Set<number>> {
  const result = await pool.query(`SELECT driver_id FROM order_driver_declines WHERE order_id = $1`, [orderId]);
  return new Set(result.rows.map((r) => Number(r.driver_id)));
}

async function tellDriversToQuote(orderId: number, driverIds: number[]): Promise<number> {
  if (driverIds.length === 0) return 0;
  const told = await pool.query(
    `SELECT DISTINCT user_id FROM user_notifications
     WHERE order_id = $1 AND type = 'quote_request' AND user_id = ANY($2::int[])`,
    [orderId, driverIds]
  );
  const already = new Set(told.rows.map((r) => Number(r.user_id)));
  const fresh = driverIds.filter((id) => !already.has(id));
  if (fresh.length === 0) return 0;
  await notifyUsers({
    user_ids: fresh,
    order_id: orderId,
    type: "quote_request",
    title: "Price requested",
    body: `A seller wants your price for a segment on shipment #${orderId}. Answer it in your Response inbox.`,
    link: "/inbox",
  });
  return fresh.length;
}

/** Pick-up orders: the seller says the item is packed and can be collected. */
export async function markReadyForCollection(orderId: number, ctx: OrderContext): Promise<OrderResponse> {
  const order = await getOrderById(orderId, ctx);
  if (!order) throw new OrderError("Order not found", 404);
  assertSeller(order, ctx);
  if (order.shipping_method !== "pickup") {
    throw new OrderError("Use Pickup ready once the drivers have confirmed the route", 409);
  }
  if (order.tracking_status === "PICKUP_AVAILABLE") return order;
  if (order.tracking_status !== "CONFIRMED") {
    throw new OrderError(
      order.tracking_status === "AWAITING_CONNECT" ? "Accept the order first" : "This order is already closed",
      409
    );
  }
  const unpaid = await unpaidCardReason(orderId);
  if (unpaid) throw new OrderError(unpaid, 409);
  await pool.query(
    `UPDATE orders SET tracking_status = 'PICKUP_AVAILABLE', pickup_ready_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [orderId]
  );
  await pool.query(`INSERT INTO order_status_history (order_id, status, updated_by) VALUES ($1, 'PICKUP_AVAILABLE', $2)`, [
    orderId,
    ctx.userId,
  ]);
  await notifyUsers({
    user_ids: [order.receiver_user_id],
    order_id: orderId,
    type: "pickup_ready",
    title: `Order #${orderId} is ready to collect`,
    body: `${order.product?.name ?? "Your order"} is packed. Collect it at ${order.sender_address || "the seller's address"}.`,
    link: `/purchases/${orderId}`,
  }).catch((err) => console.error("[notifications] ready_for_collection failed:", err));
  const refreshed = await getOrderById(orderId, ctx);
  if (!refreshed) throw new OrderError("Failed to load order", 500);
  return refreshed;
}
