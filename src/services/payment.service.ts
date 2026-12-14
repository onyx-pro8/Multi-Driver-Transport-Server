import { pool } from "../database";
import { PAYMENT_CURRENCY } from "../models/payments.model";
import { DRIVER_PAYMENT_TYPES, PAYMENT_TYPES, type PaymentType } from "../models/mdtms.model";
import { defaultPaymentPackageEntry } from "../models/paymentPackage.model";
import { isPffPaymentMethod } from "../utils/paymentFlow";
import { askBuyerToPay, closePaymentPage, getCardPaymentView, type CardPaymentView } from "./cardPayment.service";
import { notifyOrderAudience } from "./notification.service";
import { OrderError, type OrderContext } from "./order.service";
import { getOrderRouteLockInfo } from "./orderRouteLock.service";
import { cardPaymentsOn } from "./paymentSettings.service";
import { isPayoutActive } from "./payoutAccount.service";

/**
 * Draft: Review Payment. How the buyer pays, and whether the money was received.
 *
 *  - The buyer may change the payment type until the route is confirmed.
 *  - Card payments inside MDTMS record themselves (see cardPayment.service).
 *  - For every other type the seller (or the System Admin) marks the payment
 *    paid, and refunded; MDTMS only keeps the record.
 */

export type PaymentStatus = "unpaid" | "paid" | "refunded";

export const PAYMENT_TYPE_LABELS: Record<PaymentType, string> = {
  pff: "Pay to Forwarder",
  cod: "Cash on Delivery",
  cash: "Cash",
  online: "Online",
};

const STATUS_LABELS: Record<PaymentStatus, string> = { unpaid: "Unpaid", paid: "Paid", refunded: "Refunded" };

/** Before pickup: the route can still change, so the payment type can too. */
const EARLY = new Set(["AWAITING_CONNECT", "CONFIRMED", "ROUTES_IN_PROGRESS", "ROUTES_READY"]);
const CLOSED = new Set(["CANCELLED", "REJECTED"]);

export interface PaymentEvent {
  id: number;
  kind: "type" | "status";
  old_value: string | null;
  new_value: string;
  note: string | null;
  actor_name: string | null;
  created_at: string;
}

export interface OrderPayment {
  order_id: number;
  payment_type: string;
  payment_type_label: string;
  payment_status: PaymentStatus;
  paid_at: string | null;
  refunded_at: string | null;
  payment_note: string | null;
  goods_total: number | null;
  storage_fee: number;
  currency: string;
  /** The card side of the order; null when it is not paid by card inside MDTMS. */
  card: CardPaymentView | null;
  /** Buyer: the types the seller accepts for this order. `card`: paid inside MDTMS. */
  type_options: { value: PaymentType; label: string; card: boolean }[];
  can_change_type: boolean;
  change_blocked_reason: string | null;
  /** Seller or admin: the statuses they can record next. */
  status_options: PaymentStatus[];
  events: PaymentEvent[];
}

interface PaymentRow {
  id: number;
  sender_user_id: number;
  receiver_user_id: number;
  payment_method: string;
  card_payment: boolean;
  payment_status: PaymentStatus;
  shipping_method: string;
  tracking_status: string;
  product_methods: PaymentType[] | null;
  goods_total: number | null;
  storage_fee: number;
  currency: string;
  paid_at: Date | null;
  refunded_at: Date | null;
  payment_note: string | null;
}

async function loadRow(orderId: number): Promise<PaymentRow> {
  const result = await pool.query(
    `SELECT o.id, o.sender_user_id, o.receiver_user_id, o.payment_method, o.card_payment, o.payment_status, o.shipping_method,
            o.tracking_status, o.goods_total, o.storage_fee, o.currency, o.paid_at, o.refunded_at, o.payment_note,
            p.payment_methods AS product_methods
     FROM orders o LEFT JOIN products p ON p.id = o.product_id
     WHERE o.id = $1`,
    [orderId]
  );
  const r = result.rows[0];
  if (!r) throw new OrderError("Order not found", 404);
  const methods = Array.isArray(r.product_methods) ? (r.product_methods as string[]) : null;
  return {
    id: Number(r.id),
    sender_user_id: Number(r.sender_user_id),
    receiver_user_id: Number(r.receiver_user_id),
    payment_method: String(r.payment_method ?? ""),
    card_payment: Boolean(r.card_payment),
    payment_status: (["paid", "refunded"].includes(String(r.payment_status)) ? r.payment_status : "unpaid") as PaymentStatus,
    shipping_method: String(r.shipping_method ?? "mdtms"),
    tracking_status: String(r.tracking_status),
    product_methods: methods ? (methods.filter((m) => (PAYMENT_TYPES as readonly string[]).includes(m)) as PaymentType[]) : null,
    goods_total: r.goods_total == null ? null : Number(r.goods_total),
    storage_fee: Number(r.storage_fee ?? 0),
    currency: String(r.currency ?? "USD"),
    paid_at: r.paid_at ? new Date(r.paid_at) : null,
    refunded_at: r.refunded_at ? new Date(r.refunded_at) : null,
    payment_note: r.payment_note == null ? null : String(r.payment_note),
  };
}

function typeLabel(type: string, card = false): string {
  if (type === "online" && card) return "Card";
  return PAYMENT_TYPE_LABELS[type as PaymentType] ?? type;
}

/** "Online" on this order would mean paying by card inside MDTMS. */
async function cardOffered(row: PaymentRow): Promise<boolean> {
  return row.currency === PAYMENT_CURRENCY && (await cardPaymentsOn()) && (await isPayoutActive(row.sender_user_id));
}

/** The types the buyer may pick: what the seller accepts, and what the shipment method allows. */
function typeOptions(row: PaymentRow): PaymentType[] {
  const accepted = row.product_methods ?? [...PAYMENT_TYPES];
  return accepted.filter((t) => row.shipping_method !== "pickup" || !DRIVER_PAYMENT_TYPES.includes(t));
}

/** Why the payment type can no longer change, or null when it can. */
async function changeBlockedReason(row: PaymentRow): Promise<string | null> {
  if (CLOSED.has(row.tracking_status)) return "This order is closed.";
  if (row.payment_status !== "unpaid") return "The payment is already recorded.";
  if (row.shipping_method === "pickup") {
    return row.tracking_status === "DELIVERED" ? "This order is collected." : null;
  }
  if (!EARLY.has(row.tracking_status)) return "The order is on its way.";
  const selection = await pool.query(
    `SELECT 1 FROM route_selections WHERE order_id = $1 AND status = 'confirmed' LIMIT 1`,
    [row.id]
  );
  if ((selection.rowCount ?? 0) > 0) return "Every driver has confirmed the route.";
  return null;
}

function statusOptions(row: PaymentRow): PaymentStatus[] {
  if (row.card_payment) return [];
  if (row.tracking_status === "REJECTED") return [];
  if (row.payment_status === "unpaid") return row.tracking_status === "CANCELLED" ? [] : ["paid"];
  if (row.payment_status === "paid") return ["refunded", "unpaid"];
  return [];
}

async function loadEvents(orderId: number): Promise<PaymentEvent[]> {
  const result = await pool.query(
    `SELECT e.*, u.full_name FROM order_payment_events e LEFT JOIN users u ON u.id = e.actor_user_id
     WHERE e.order_id = $1 ORDER BY e.created_at DESC, e.id DESC`,
    [orderId]
  );
  return result.rows.map((r) => ({
    id: Number(r.id),
    kind: String(r.kind) as PaymentEvent["kind"],
    old_value: r.old_value == null ? null : String(r.old_value),
    new_value: String(r.new_value),
    note: r.note == null ? null : String(r.note),
    actor_name: r.full_name == null ? null : String(r.full_name),
    created_at: new Date(r.created_at).toISOString(),
  }));
}

function isSeller(row: PaymentRow, ctx: OrderContext) {
  return ctx.role === "sender" && row.sender_user_id === ctx.userId;
}
function isBuyer(row: PaymentRow, ctx: OrderContext) {
  return ctx.role === "receiver" && row.receiver_user_id === ctx.userId;
}

export async function getOrderPayment(orderId: number, ctx: OrderContext): Promise<OrderPayment> {
  const row = await loadRow(orderId);
  if (ctx.role !== "admin" && !isSeller(row, ctx) && !isBuyer(row, ctx)) throw new OrderError("Order not found", 404);
  const blocked = await changeBlockedReason(row);
  const canRecord = ctx.role === "admin" || isSeller(row, ctx);
  const options = typeOptions(row);
  const card = options.includes("online") && blocked == null && (await cardOffered(row));
  return {
    order_id: row.id,
    payment_type: row.payment_method,
    payment_type_label: typeLabel(row.payment_method, row.card_payment),
    payment_status: row.payment_status,
    paid_at: row.paid_at?.toISOString() ?? null,
    refunded_at: row.refunded_at?.toISOString() ?? null,
    payment_note: row.payment_note,
    goods_total: row.goods_total,
    storage_fee: row.storage_fee,
    currency: row.currency,
    card: await getCardPaymentView(orderId, ctx.role === "admin" ? "admin" : isSeller(row, ctx) ? "seller" : "buyer"),
    type_options: options.map((value) => ({ value, label: typeLabel(value, card), card: card && value === "online" })),
    can_change_type: (isBuyer(row, ctx) || ctx.role === "admin") && blocked == null && options.length > 1,
    change_blocked_reason: blocked,
    status_options: canRecord ? statusOptions(row) : [],
    events: await loadEvents(orderId),
  };
}

/** The buyer picks another payment type the seller accepts, before the route is confirmed. */
export async function changePaymentType(orderId: number, ctx: OrderContext, type: PaymentType): Promise<OrderPayment> {
  const row = await loadRow(orderId);
  if (!isBuyer(row, ctx) && ctx.role !== "admin") {
    if (isSeller(row, ctx)) throw new OrderError("Only the buyer chooses how to pay", 403);
    throw new OrderError("Order not found", 404);
  }
  const blocked = await changeBlockedReason(row);
  if (blocked) throw new OrderError(`${blocked} The payment type can no longer change.`, 409);
  const card = type === "online" && (await cardOffered(row));
  if (type === row.payment_method && card === row.card_payment) {
    throw new OrderError(`You already pay by ${typeLabel(type, card)}`, 409);
  }
  if (!typeOptions(row).includes(type)) {
    throw new OrderError(
      row.shipping_method === "pickup" && DRIVER_PAYMENT_TYPES.includes(type)
        ? "Pay to Forwarder and Cash on Delivery need MDTMS delivery"
        : "The seller does not accept this payment type",
      422
    );
  }

  const paidMeanwhile = () => new OrderError("The card payment arrived a moment ago, so the payment type can no longer change.", 409);
  if (row.card_payment && (await closePaymentPage(orderId)) === "paid") throw paidMeanwhile();
  if (card) {
    // The drivers who are answering now set their price in another currency.
    const other = await pool.query(
      `SELECT u.full_name, sc.currency FROM route_selections rs
       JOIN route_segment_costs sc ON sc.route_id = rs.selected_route_id JOIN users u ON u.id = sc.transporter_id
       WHERE rs.order_id = $1 AND rs.status <> 'rejected' AND sc.currency <> $2 LIMIT 1`,
      [orderId, PAYMENT_CURRENCY]
    );
    if (other.rows[0]) {
      throw new OrderError(
        `${other.rows[0].full_name}'s price is in ${other.rows[0].currency}. Card payments are in ${PAYMENT_CURRENCY} only, so ask the seller to choose another route first.`,
        409
      );
    }
  }

  // Pay to Forwarder sends the money on its own route first, so the routes
  // found so far no longer fit. They are cleared and the seller searches again.
  const flowChanges = isPffPaymentMethod(row.payment_method) !== isPffPaymentMethod(type);
  let routesCleared = false;
  if (flowChanges && row.shipping_method !== "pickup") {
    const lock = await getOrderRouteLockInfo(orderId);
    if (lock.locked) {
      throw new OrderError(
        "Drivers are confirming a route for the current payment type. Ask the seller to choose the route again first.",
        409
      );
    }
    await pool.query(`DELETE FROM route_selections WHERE order_id = $1 AND status <> 'confirmed'`, [orderId]);
    const removed = await pool.query(`DELETE FROM order_routes WHERE order_id = $1 RETURNING id`, [orderId]);
    routesCleared = (removed.rowCount ?? 0) > 0;
    if (routesCleared && row.tracking_status === "ROUTES_READY") {
      await pool.query(`UPDATE orders SET tracking_status = 'CONFIRMED' WHERE id = $1`, [orderId]);
    }
  }

  const saved = await pool.query(
    `UPDATE orders SET payment_method = $2, payment_packages = $3::jsonb, card_payment = $4, card_due_since = NULL, card_reminded_at = NULL,
            updated_at = NOW()
     WHERE id = $1 AND payment_status = 'unpaid'`,
    [orderId, type, JSON.stringify(isPffPaymentMethod(type) ? [defaultPaymentPackageEntry("cash")] : []), card]
  );
  if (!saved.rowCount) throw paidMeanwhile();
  await pool.query(
    `INSERT INTO order_payment_events (order_id, kind, old_value, new_value, actor_user_id) VALUES ($1, 'type', $2, $3, $4)`,
    [orderId, row.card_payment ? "card" : row.payment_method, card ? "card" : type, ctx.userId]
  );
  // A pick-up order the seller has accepted can be paid at once.
  if (card) await askBuyerToPay(orderId, isBuyer(row, ctx) ? "quiet" : "first");

  const drivers = await pool.query(
    `SELECT DISTINCT sc.transporter_id FROM route_selections rs
     JOIN route_segment_costs sc ON sc.route_id = rs.selected_route_id
     WHERE rs.order_id = $1 AND rs.status = 'pending'`,
    [orderId]
  );
  const who = ctx.role === "admin" ? "The System Admin" : "The buyer";
  await notifyOrderAudience({
    order_id: orderId,
    type: "payment",
    title: `Order #${orderId}: payment changed to ${typeLabel(type, card)}`,
    body: `${who} changed the payment from ${typeLabel(row.payment_method, row.card_payment)} to ${typeLabel(type, card)}.${
      routesCleared ? " The routes found so far no longer fit: find routes again." : ""
    }`,
    seller_id: row.sender_user_id,
    buyer_id: ctx.role === "admin" ? row.receiver_user_id : null,
    driver_ids: drivers.rows.map((r) => Number(r.transporter_id)),
    exclude_user_id: ctx.userId,
  });
  return getOrderPayment(orderId, ctx);
}

/** The seller or the System Admin records that the money was received, or refunded. */
export async function setPaymentStatus(
  orderId: number,
  ctx: OrderContext,
  status: PaymentStatus,
  note?: string
): Promise<OrderPayment> {
  const row = await loadRow(orderId);
  if (!isSeller(row, ctx) && ctx.role !== "admin") {
    if (isBuyer(row, ctx)) throw new OrderError("The seller records the payment", 403);
    throw new OrderError("Order not found", 404);
  }
  if (row.card_payment) {
    throw new OrderError("This order is paid by card inside MDTMS, which keeps the record by itself.", 409);
  }
  if (status === row.payment_status) throw new OrderError(`The payment is already ${STATUS_LABELS[status].toLowerCase()}`, 409);
  const allowed = ctx.role === "admin" ? (["unpaid", "paid", "refunded"] as PaymentStatus[]) : statusOptions(row);
  if (!allowed.includes(status) || (status === "refunded" && row.payment_status !== "paid")) {
    throw new OrderError(
      status === "refunded"
        ? "Only a paid order can be refunded"
        : row.payment_status === "refunded"
          ? "This payment was refunded"
          : "This order is closed",
      409
    );
  }
  const text = note?.trim().slice(0, 500) || null;
  await pool.query(
    `UPDATE orders
     SET payment_status = $2,
         paid_at = CASE WHEN $2 = 'paid' THEN NOW() WHEN $2 = 'unpaid' THEN NULL ELSE paid_at END,
         refunded_at = CASE WHEN $2 = 'refunded' THEN NOW() ELSE NULL END,
         payment_note = COALESCE($3, payment_note),
         updated_at = NOW()
     WHERE id = $1`,
    [orderId, status, text]
  );
  await pool.query(
    `INSERT INTO order_payment_events (order_id, kind, old_value, new_value, note, actor_user_id)
     VALUES ($1, 'status', $2, $3, $4, $5)`,
    [orderId, row.payment_status, status, text, ctx.userId]
  );
  const title =
    status === "paid"
      ? `Payment received for order #${orderId}`
      : status === "refunded"
        ? `Order #${orderId} refunded`
        : `Order #${orderId} marked unpaid`;
  await notifyOrderAudience({
    order_id: orderId,
    type: "payment",
    title,
    body: `${ctx.role === "admin" ? "The System Admin" : "The seller"} recorded the payment as ${STATUS_LABELS[status].toLowerCase()}${
      text ? `: ${text}` : "."
    }`,
    seller_id: ctx.role === "admin" ? row.sender_user_id : null,
    buyer_id: row.receiver_user_id,
    exclude_user_id: ctx.userId,
  });
  return getOrderPayment(orderId, ctx);
}
