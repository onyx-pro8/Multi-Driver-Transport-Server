import { randomInt } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../database";
import { storageRatePerHour } from "../models/mdtms.model";
import { PAYMENT_CURRENCY, cadText, fromCents, toCents } from "../models/payments.model";
import { quantityText } from "../utils/format";
import { inTransaction, postLedger, type LedgerLine } from "./ledger.service";
import { getMdtmsSettings } from "./mdtmsSettings.service";
import { notifyOrderAudience, notifyUsers, orderLinkFor } from "./notification.service";
import { reportBlockedReason } from "./orderHold.service";
import { getPaymentSettings, platformFeeCents, publicSiteUrl } from "./paymentSettings.service";
import { activePayees } from "./payoutAccount.service";
import { addRefund, alertAdmins, listRefunds, refundRest, sendRefund, type RefundView } from "./refund.service";
import { StripeCallError, getStripeGateway, isLiveMode, requireStripe, type StripeMode } from "./stripeGateway.service";
import { sendSzpNotice } from "./szpNotice.service";

/**
 * Card payments: the buyer pays the whole order once, on Stripe's own page.
 *
 *  - The amount is known when every driver has confirmed the route (or, for a
 *    pick-up order, when the seller has accepted it). The buyer pays then.
 *  - Only what Stripe itself says counts. A message from Stripe, or the buyer
 *    coming back, only makes MDTMS look.
 *  - A payment that no longer fits the order (cancelled, or the route changed
 *    while the buyer was paying) goes straight back to the card.
 *  - What each person earns is fixed at that moment; nothing is paid out yet.
 */

export class CardPaymentError extends Error {
  status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

type Db = Pick<PoolClient, "query">;

/** Stripe closes the payment page after this time. */
const PAGE_OPEN_MINUTES = 60;
/** A page about to close is replaced by a new one. */
const PAGE_LEFT_MINUTES = 10;
const REMIND_AFTER_HOURS = 6;
/** Stripe's smallest card payment. */
const SMALLEST_PAYMENT_CENTS = 50;

const CLOSED = new Set(["CANCELLED", "REJECTED", "DELIVERED"]);

// ---------------------------------------------------------------------------
// What the buyer pays
// ---------------------------------------------------------------------------

export interface BillLine {
  kind: "goods" | "transport" | "storage" | "platform";
  /** The job this pays for, such as "12-LEG1". */
  task_id: string;
  label: string;
  cents: number;
  /** Who earns it; null for the platform. */
  payee_user_id: number | null;
  segment_index: number | null;
  booking_id: number | null;
}

export interface Bill {
  lines: BillLine[];
  total_cents: number;
  /** Why this cannot be paid by card as it is, in words for the buyer. */
  problem: string | null;
}

interface CardOrder {
  id: number;
  seller_id: number;
  buyer_id: number;
  buyer_email: string | null;
  card_payment: boolean;
  payment_status: string;
  tracking_status: string;
  pickup: boolean;
  currency: string;
  goods_cents: number;
  goods_label: string;
  /** The route every driver has confirmed. */
  route_id: number | null;
  deleted: boolean;
}

async function loadCardOrder(db: Db, orderId: number, lock = false): Promise<CardOrder | null> {
  const result = await db.query(
    `SELECT o.id, o.sender_user_id, o.receiver_user_id, o.card_payment, o.payment_status, o.tracking_status, o.shipping_method,
            o.currency, o.goods_total, o.product_qty, o.package_description, o.deleted_at,
            p.name AS product_name, p.unit AS product_unit, b.email AS buyer_email,
            (SELECT rs.selected_route_id FROM route_selections rs
             WHERE rs.order_id = o.id AND rs.route_purpose = 'standard' AND rs.status = 'confirmed') AS route_id
     FROM orders o
     JOIN users b ON b.id = o.receiver_user_id
     LEFT JOIN products p ON p.id = o.product_id
     WHERE o.id = $1 ${lock ? "FOR UPDATE OF o" : ""}`,
    [orderId]
  );
  const r = result.rows[0];
  if (!r) return null;
  const goods = r.product_name
    ? `${r.product_name}${r.product_qty == null ? "" : `, ${quantityText(Number(r.product_qty), r.product_unit)}`}`
    : String(r.package_description || "Goods");
  return {
    id: Number(r.id),
    seller_id: Number(r.sender_user_id),
    buyer_id: Number(r.receiver_user_id),
    buyer_email: r.buyer_email ?? null,
    card_payment: Boolean(r.card_payment),
    payment_status: String(r.payment_status),
    tracking_status: String(r.tracking_status),
    pickup: String(r.shipping_method) === "pickup",
    currency: String(r.currency ?? ""),
    goods_cents: toCents(r.goods_total),
    goods_label: goods,
    route_id: r.route_id == null ? null : Number(r.route_id),
    deleted: r.deleted_at != null,
  };
}

/** Why the buyer cannot pay now, or null when they can. */
function notDueReason(o: CardOrder): string | null {
  if (!o.card_payment) return "This order is not paid by card inside MDTMS.";
  if (o.payment_status === "paid") return "This order is already paid.";
  if (o.payment_status === "refunded") return "This payment was sent back.";
  if (o.deleted || CLOSED.has(o.tracking_status)) return "This order is closed.";
  if (o.tracking_status === "AWAITING_CONNECT") {
    return o.pickup
      ? "You can pay as soon as the seller accepts the order."
      : "You can pay once the seller has accepted the order and every driver has confirmed. The price of the delivery is known then.";
  }
  if (!o.pickup && o.route_id == null) {
    return "You can pay as soon as every driver has confirmed. The price of the delivery is known then.";
  }
  return null;
}

/** Everything the buyer pays for, and who earns each part. */
async function buildBill(db: Db, o: CardOrder): Promise<Bill> {
  const lines: BillLine[] = [];
  const add = (line: Partial<BillLine> & Pick<BillLine, "kind" | "task_id" | "label" | "cents">) => {
    if (line.cents > 0) lines.push({ payee_user_id: null, segment_index: null, booking_id: null, ...line });
  };
  let problem: string | null = null;
  if (o.currency !== PAYMENT_CURRENCY) problem = `This order is priced in ${o.currency}. Card payments are in ${PAYMENT_CURRENCY} only.`;
  add({ kind: "goods", task_id: `${o.id}-GOODS`, label: o.goods_label, cents: o.goods_cents, payee_user_id: o.seller_id });

  const settings = await getPaymentSettings();
  let transport = 0;
  let platform = 0;
  if (!o.pickup && o.route_id != null) {
    const segments = await db.query(
      `SELECT sc.segment_index, sc.transporter_id, sc.final_cost, sc.booking_fee, sc.cost_status, sc.currency, u.full_name
       FROM route_segment_costs sc JOIN users u ON u.id = sc.transporter_id
       WHERE sc.route_id = $1 ORDER BY sc.segment_index`,
      [o.route_id]
    );
    for (const [i, s] of segments.rows.entries()) {
      if (s.final_cost == null) problem ??= `${s.full_name} has not set a price yet.`;
      else if (String(s.currency) !== PAYMENT_CURRENCY) problem ??= `${s.full_name}'s price is in ${s.currency}. Card payments are in ${PAYMENT_CURRENCY} only.`;
      const price = toCents(s.final_cost);
      // The booking fee is the platform's part of a price MDTMS worked out; a driver's own price is all theirs.
      const cut = String(s.cost_status) === "calculated" ? Math.min(toCents(s.booking_fee), price) : 0;
      transport += price;
      platform += cut;
      const leg = segments.rows.length > 1 ? `Transport ${i + 1} of ${segments.rows.length}` : "Transport";
      add({
        kind: "transport", task_id: `${o.id}-LEG${Number(s.segment_index) + 1}`, label: `${leg}: ${s.full_name}`, cents: price - cut,
        payee_user_id: Number(s.transporter_id), segment_index: Number(s.segment_index),
      });
    }
    const boxes = await db.query(
      `SELECT b.id, b.handover_index, s.name, s.owner_user_id, s.temperature, s.user_rate_per_hour, s.system_rate_per_hour, s.use_system_rate
       FROM pitstop_bookings b JOIN pitstop_storages s ON s.id = b.storage_id
       WHERE b.route_id = $1 AND b.status NOT IN ('cancelled', 'not_needed') ORDER BY b.handover_index`,
      [o.route_id]
    );
    if (boxes.rows.length > 0) {
      const { storage_base_rates } = await getMdtmsSettings();
      for (const b of boxes.rows) {
        add({
          kind: "storage", task_id: `${o.id}-STORE${Number(b.handover_index) + 1}`,
          label: `Storage at ${b.name}, up to ${settings.storage_limit_hours} hours`,
          cents: toCents(storageRatePerHour(b, storage_base_rates) * settings.storage_limit_hours),
          payee_user_id: Number(b.owner_user_id), segment_index: Number(b.handover_index), booking_id: Number(b.id),
        });
      }
    }
  }
  platform += platformFeeCents(settings, o.goods_cents + transport);
  add({ kind: "platform", task_id: `${o.id}-FEE`, label: "Service fee", cents: platform });

  const total = lines.reduce((sum, l) => sum + l.cents, 0);
  if (total < SMALLEST_PAYMENT_CENTS) problem ??= `The smallest card payment is ${cadText(SMALLEST_PAYMENT_CENTS)}.`;
  return { lines, total_cents: total, problem };
}

// ---------------------------------------------------------------------------
// The payment page
// ---------------------------------------------------------------------------

interface PaymentRow {
  id: number;
  order_id: number;
  livemode: boolean;
  status: "creating" | "open" | "paid" | "stray" | "expired" | "failed";
  amount_cents: number;
  goods_cents: number;
  lines: BillLine[];
  route_id: number | null;
  session_id: string | null;
  session_url: string | null;
  expires_at: Date | null;
  fee_cents: number | null;
  refunded_cents: number;
  paid_at: Date | null;
  created_at: Date;
}

async function currentPage(orderId: number): Promise<PaymentRow | null> {
  const result = await pool.query(
    `SELECT * FROM card_payments WHERE order_id = $1 AND livemode = $2 AND status IN ('creating', 'open')`,
    [orderId, isLiveMode()]
  );
  return (result.rows[0] as PaymentRow | undefined) ?? null;
}

async function failPage(id: number, error: string): Promise<void> {
  await pool.query(`UPDATE card_payments SET status = 'failed', error = $2, updated_at = NOW() WHERE id = $1 AND status = 'creating'`, [
    id,
    error.slice(0, 500),
  ]);
}

const sameBill = (row: PaymentRow, bill: Bill, o: CardOrder) =>
  row.amount_cents === bill.total_cents && row.route_id === o.route_id &&
  row.lines.length === bill.lines.length &&
  row.lines.every((l, i) => l.task_id === bill.lines[i].task_id && l.cents === bill.lines[i].cents && l.payee_user_id === bill.lines[i].payee_user_id);

/** Opens Stripe's payment page for the buyer, or says that the order turned out to be paid already. */
export async function startCardPayment(orderId: number, buyerId: number): Promise<{ url: string } | { paid: true }> {
  const stripe = requireStripe();
  const site = publicSiteUrl();
  if (!site) throw new CardPaymentError("This server does not know its website address (MDTMS_PUBLIC_URL)", 503);
  const order = await loadCardOrder(pool, orderId);
  if (!order || order.deleted || order.buyer_id !== buyerId) throw new CardPaymentError("Order not found", 404);
  if (order.card_payment && order.payment_status === "paid") return { paid: true };
  const reason = notDueReason(order);
  if (reason) throw new CardPaymentError(reason);
  const bill = await buildBill(pool, order);
  if (bill.problem) throw new CardPaymentError(`${bill.problem} Ask the System Admin for help.`);

  const opening = new CardPaymentError("The payment page is opening. Try again in a moment.");
  const page = await currentPage(orderId);
  if (page?.status === "creating") {
    if (Date.now() - new Date(page.created_at).getTime() < 60_000) throw opening;
    // The server stopped while making it. Nobody ever saw that page, so it cannot be paid.
    await failPage(page.id, "The page was never opened");
  } else if (page) {
    const usable = sameBill(page, bill, order) && page.session_url && new Date(page.expires_at!).getTime() > Date.now() + PAGE_LEFT_MINUTES * 60_000;
    if (usable) {
      const status = await checkPayment(page.id);
      if (status === "paid") return { paid: true };
      if (status === "open") return { url: page.session_url! };
    } else if ((await closePaymentPage(orderId)) === "paid") return { paid: true };
  }

  let id: number;
  try {
    const saved = await pool.query(
      `INSERT INTO card_payments (order_id, livemode, amount_cents, goods_cents, lines, route_id)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING id`,
      [orderId, isLiveMode(), bill.total_cents, order.goods_cents, JSON.stringify(bill.lines), order.pickup ? null : order.route_id]
    );
    id = Number(saved.rows[0].id);
  } catch (err) {
    if ((err as { code?: string }).code === "23505") throw opening;
    throw err;
  }

  const expires = new Date(Date.now() + PAGE_OPEN_MINUTES * 60_000);
  let session: { id: string; url: string };
  try {
    session = await stripe.createCheckout({
      payment_id: id,
      order_id: orderId,
      email: order.buyer_email,
      lines: bill.lines.map((l) => ({ label: l.label, amount_cents: l.cents })),
      success_url: `${site}${orderLinkFor("buyer", orderId)}?payment=done`,
      cancel_url: `${site}${orderLinkFor("buyer", orderId)}?payment=back`,
      expires_at: expires,
      key: `mdtms-checkout-${id}`,
    });
  } catch (err) {
    // Even if Stripe did make it, nobody has its address: it closes unused.
    await failPage(id, err instanceof Error ? err.message : String(err));
    throw err;
  }
  const opened = await pool.query(
    `UPDATE card_payments SET status = 'open', session_id = $2, session_url = $3, expires_at = $4, updated_at = NOW()
     WHERE id = $1 AND status = 'creating' RETURNING id`,
    [id, session.id, session.url, expires]
  );
  if (!opened.rows[0]) {
    await stripe.expireCheckout(session.id).catch(() => undefined);
    throw new CardPaymentError("This order just changed. Look at it again before you pay.");
  }
  return { url: session.url };
}

/**
 * Closes the payment page, because the order changes. "paid" when the buyer
 * paid on it a moment ago: the payment is recorded then, and the change should
 * be thought about again.
 */
export async function closePaymentPage(orderId: number): Promise<"closed" | "paid"> {
  const page = await currentPage(orderId);
  if (!page) return "closed";
  if (page.status === "creating") {
    await failPage(page.id, "The order changed");
    return "closed";
  }
  try {
    await requireStripe().expireCheckout(page.session_id!);
  } catch (err) {
    if (!(err instanceof StripeCallError) || err.outcome !== "refused") throw err;
    // It was closed already: paid, or out of time.
    const status = await checkPayment(page.id);
    if (status === "paid" || status === "stray") return "paid";
  }
  await pool.query(`UPDATE card_payments SET status = 'expired', updated_at = NOW() WHERE id = $1 AND status = 'open'`, [page.id]);
  return "closed";
}

// ---------------------------------------------------------------------------
// Recording a payment
// ---------------------------------------------------------------------------

/** Why this payment does not belong on the order any more, or null when it does. */
function strayReason(row: PaymentRow, o: CardOrder): string | null {
  if (o.deleted || CLOSED.has(o.tracking_status)) return "the order was closed before your payment arrived";
  if (o.payment_status !== "unpaid") return "the order was already paid";
  if (!o.card_payment) return "you changed to another payment type";
  if (!o.pickup && row.route_id !== o.route_id) return "the delivery changed before your payment arrived";
  if (row.goods_cents !== o.goods_cents) return "the order changed before your payment arrived";
  return null;
}

async function postStripeFee(db: Db, row: { id: number; order_id: number; livemode: boolean }, cents: number): Promise<void> {
  await postLedger(db, {
    reference: `stripe-fee:${row.id}`, kind: "stripe_fee", livemode: row.livemode, order_id: row.order_id,
    lines: [{ account: "stripe_fees", amount_cents: cents }, { account: "stripe_balance", amount_cents: -cents }],
  });
}

/**
 * Asks Stripe about one payment page and saves the answer. This is the only
 * place where an order becomes paid by card.
 */
export async function checkPayment(paymentId: number): Promise<PaymentRow["status"]> {
  const found = await pool.query(`SELECT * FROM card_payments WHERE id = $1`, [paymentId]);
  const known = found.rows[0] as PaymentRow | undefined;
  if (!known) throw new Error(`Card payment ${paymentId} not found`);
  if (!known.session_id || known.livemode !== isLiveMode()) return known.status;
  if ((known.status === "paid" || known.status === "stray") && known.fee_cents != null) return known.status;

  const session = await requireStripe().getCheckout(known.session_id);
  if (!session.paid) {
    await pool.query(
      `UPDATE card_payments SET status = CASE WHEN $2 AND status = 'open' THEN 'expired' ELSE status END, checked_at = NOW() WHERE id = $1`,
      [paymentId, session.status === "expired"]
    );
    return session.status === "expired" && known.status === "open" ? "expired" : known.status;
  }
  if (session.amount_cents !== known.amount_cents || session.currency !== PAYMENT_CURRENCY || !session.charge_id) {
    throw new Error(
      `Stripe's payment ${session.id} (${session.amount_cents} ${session.currency}) does not match card payment ${paymentId} (${known.amount_cents} ${PAYMENT_CURRENCY})`
    );
  }

  const done = await inTransaction(async (client) => {
    const order = (await loadCardOrder(client, known.order_id, true))!;
    const row = (await client.query(`SELECT * FROM card_payments WHERE id = $1 FOR UPDATE`, [paymentId])).rows[0] as PaymentRow;
    if (row.status === "paid" || row.status === "stray") {
      if (row.fee_cents == null && session.fee_cents != null) {
        await client.query(`UPDATE card_payments SET fee_cents = $2, checked_at = NOW() WHERE id = $1`, [paymentId, session.fee_cents]);
        await postStripeFee(client, row, session.fee_cents);
      } else await client.query(`UPDATE card_payments SET checked_at = NOW() WHERE id = $1`, [paymentId]);
      return { status: row.status, order, row, fresh: false, refund: null };
    }
    const stray = strayReason(row, order);
    const status = stray ? ("stray" as const) : ("paid" as const);
    await client.query(
      `UPDATE card_payments
       SET status = $2, payment_intent_id = $3, charge_id = $4, fee_cents = $5, error = $6, paid_at = NOW(), checked_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [paymentId, status, session.payment_intent_id, session.charge_id, session.fee_cents, stray]
    );
    const base = { livemode: row.livemode, order_id: row.order_id };
    let refund: number | null = null;
    if (stray) {
      await postLedger(client, {
        ...base, reference: `payment:${paymentId}`, kind: "stray_payment", note: stray,
        lines: [{ account: "stripe_balance", amount_cents: row.amount_cents }, { account: "refunds_payable", amount_cents: -row.amount_cents }],
      });
      refund = await addRefund(client, { card_payment_id: paymentId, kind: "stray", amount_cents: row.amount_cents, reason: stray });
    } else {
      const shares: LedgerLine[] = row.lines.map((l) =>
        l.kind === "platform" || l.payee_user_id == null
          ? { account: "platform_revenue", amount_cents: -l.cents }
          : l.kind === "storage"
            ? { account: "storage_held", amount_cents: -l.cents }
            : { account: "payee_pending", user_id: l.payee_user_id, amount_cents: -l.cents }
      );
      await postLedger(client, {
        ...base, reference: `payment:${paymentId}`, kind: "payment",
        lines: [{ account: "stripe_balance", amount_cents: row.amount_cents }, ...shares],
      });
      for (const l of row.lines) {
        if (l.kind === "platform" || l.payee_user_id == null) continue;
        await client.query(
          `INSERT INTO earning_allocations
             (card_payment_id, order_id, livemode, task_id, kind, payee_user_id, label, segment_index, booking_id, amount_cents)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [paymentId, row.order_id, row.livemode, l.task_id, l.kind, l.payee_user_id, l.label, l.segment_index, l.booking_id, l.cents]
        );
      }
      await client.query(
        `UPDATE orders SET payment_status = 'paid', paid_at = NOW(), refunded_at = NULL, card_due_since = NULL, updated_at = NOW() WHERE id = $1`,
        [row.order_id]
      );
      await client.query(
        `INSERT INTO order_payment_events (order_id, kind, old_value, new_value, note, actor_user_id) VALUES ($1, 'status', 'unpaid', 'paid', $2, $3)`,
        [row.order_id, "Paid by card", order.buyer_id]
      );
      await client.query(`INSERT INTO delivery_codes (order_id, code) VALUES ($1, $2) ON CONFLICT (order_id) DO NOTHING`, [
        row.order_id,
        newDeliveryCode(),
      ]);
    }
    if (session.fee_cents != null) await postStripeFee(client, row, session.fee_cents);
    return { status, order, row, fresh: true, refund };
  });

  if (done.fresh) {
    if (done.refund != null) {
      const refund = done.refund;
      void sendRefund(refund).catch((err) => console.error(`[refunds] refund ${refund} not sent yet:`, err instanceof Error ? err.message : err));
    } else {
      await tellPaid(done.order, done.row).catch((err) => console.error("[payments] notices about a payment failed:", err));
    }
  }
  return done.status;
}

/** Stripe says something happened to a payment page. Pages that are not ours are left alone. */
export async function checkPaymentBySession(sessionId: string): Promise<void> {
  const known = await pool.query(`SELECT id FROM card_payments WHERE session_id = $1`, [sessionId]);
  if (known.rows[0]) await checkPayment(Number(known.rows[0].id));
}

/** The buyer is back from Stripe's page: look at once instead of waiting for Stripe's message. */
export async function checkOrderPayment(orderId: number, buyerId: number): Promise<void> {
  const order = await loadCardOrder(pool, orderId);
  if (!order || order.buyer_id !== buyerId) throw new CardPaymentError("Order not found", 404);
  const page = await currentPage(orderId);
  if (page?.status === "open") await checkPayment(page.id);
}

// ---------------------------------------------------------------------------
// Rules other parts of MDTMS ask about
// ---------------------------------------------------------------------------

function waitingReason(paymentStatus: string): string | null {
  if (paymentStatus === "paid") return null;
  return paymentStatus === "refunded"
    ? "The payment went back to the buyer, so the goods stay where they are."
    : "The buyer has not paid yet. The goods can leave once the card payment is in.";
}

/**
 * Nothing moves before the buyer has paid: why the goods of this order must
 * wait, or null when they need not.
 */
export async function unpaidCardReason(orderId: number): Promise<string | null> {
  const result = await pool.query(`SELECT payment_status FROM orders WHERE id = $1 AND card_payment`, [orderId]);
  return result.rows[0] ? waitingReason(String(result.rows[0].payment_status)) : null;
}

/** What paying by card means for a driver's part of the route. */
export interface DriverCard {
  /** Why the goods must wait, or null when they need not. */
  waiting: string | null;
  /** This driver is with the buyer next and closes the order with the buyer's code. */
  enter_code: boolean;
}

/** `leg_status` is null until the driver has accepted. Null when the order is not paid by card. */
export function driverCard(leg: {
  card_payment: boolean;
  payment_status: string;
  tracking_status: string;
  leg_status: string | null;
  current_route: boolean;
  last_leg: boolean;
}): DriverCard | null {
  if (!leg.card_payment) return null;
  const hasGoods = leg.leg_status != null && leg.leg_status !== "not_started";
  return {
    waiting: waitingReason(leg.payment_status),
    enter_code: leg.payment_status === "paid" && leg.current_route && leg.last_leg && hasGoods && !CLOSED.has(leg.tracking_status),
  };
}

/**
 * For a change that a card payment rules out, such as another route or price:
 * says whether the buyer has paid by card. Inside a transaction the order is
 * locked too, so a payment cannot arrive halfway through the change.
 */
export async function isPaidByCard(orderId: number, transaction?: Db): Promise<boolean> {
  const result = await (transaction ?? pool).query(
    `SELECT card_payment AND payment_status <> 'unpaid' AS paid FROM orders WHERE id = $1 ${transaction ? "FOR UPDATE" : ""}`,
    [orderId]
  );
  return result.rows[0]?.paid === true;
}

/**
 * The order can be paid from now on: tell the buyer. Safe to call for any
 * order; does nothing when there is nothing to pay. "quiet" when the buyer is
 * looking at the order already.
 */
export async function askBuyerToPay(orderId: number, how: "first" | "reminder" | "quiet" = "first"): Promise<void> {
  const order = await loadCardOrder(pool, orderId);
  if (!order || notDueReason(order)) return;
  const reminder = how === "reminder";
  await pool.query(
    `UPDATE orders SET card_due_since = COALESCE(CASE WHEN $2 THEN card_due_since END, NOW()), card_reminded_at = CASE WHEN $2 THEN NOW() END WHERE id = $1`,
    [orderId, reminder]
  );
  const bill = await buildBill(pool, order);
  if (bill.problem) {
    if (!reminder) await alertAdmins(orderId, `Order #${orderId} cannot be paid by card`, bill.problem);
    return;
  }
  if (how === "quiet") return;
  const amount = cadText(bill.total_cents);
  const title = reminder ? `Order #${orderId} is waiting for your payment` : `Pay ${amount} for order #${orderId}`;
  const body = order.pickup
    ? `${reminder ? `${amount} is still open. ` : "The seller accepted your order. "}Pay by card, then the seller gets it ready for you to collect.`
    : `${reminder ? `${amount} is still open. ` : "Every driver has confirmed. "}Pay by card, then the seller hands the goods to the first driver.`;
  await notifyUsers({ user_ids: [order.buyer_id], order_id: orderId, type: "payment", title, body, link: orderLinkFor("buyer", orderId) });
  void sendSzpNotice({ user_id: order.buyer_id, title, body, path: orderLinkFor("buyer", orderId), link_label: "Pay now" });
}

async function tellPaid(order: CardOrder, row: PaymentRow): Promise<void> {
  const amount = cadText(row.amount_cents);
  const buyerText = order.pickup
    ? "Thank you. The seller tells you when you can collect it. Give the seller the delivery code on the order's page when you do."
    : "Thank you. The seller hands the goods to the first driver. Give the last driver the delivery code on the order's page when they arrive.";
  await notifyUsers({
    user_ids: [order.buyer_id], order_id: order.id, type: "payment",
    title: `Order #${order.id} is paid: ${amount}`, body: buyerText, link: orderLinkFor("buyer", order.id),
  });
  const sellerTitle = `Order #${order.id} is paid`;
  const sellerBody = `${order.goods_label}: the buyer paid by card. ${order.pickup ? "Pack it and mark it ready to collect." : "Pack it and mark it ready for pickup."}`;
  await notifyUsers({
    user_ids: [order.seller_id], order_id: order.id, type: "payment", title: sellerTitle, body: sellerBody, link: orderLinkFor("seller", order.id),
  });
  void sendSzpNotice({ user_id: order.seller_id, title: sellerTitle, body: sellerBody, path: orderLinkFor("seller", order.id) });
  const drivers = row.lines.filter((l) => l.kind === "transport").map((l) => l.payee_user_id!);
  await notifyOrderAudience({
    order_id: order.id, type: "payment", title: sellerTitle,
    body: "The buyer paid by card, so the delivery can start once the seller has it ready.", driver_ids: drivers, exclude_user_id: order.seller_id,
  });
  // Their money is kept for them until they register.
  const earners = [...new Set(row.lines.map((l) => l.payee_user_id).filter((id): id is number => id != null))];
  const active = await activePayees(earners);
  for (const id of earners.filter((e) => !active.has(e))) {
    await notifyUsers({
      user_ids: [id], order_id: order.id, type: "payment", link: "/payouts",
      title: "Register for payouts to receive your money",
      body: `You earn money on order #${order.id}, paid by card. MDTMS keeps it for you until you have registered.`,
    });
  }
}

// ---------------------------------------------------------------------------
// Cancelled after paying
// ---------------------------------------------------------------------------

/**
 * A paid order was cancelled. When the goods never left, the buyer gets
 * everything back. When they did, people may have earned something already, so
 * the System Admin decides; until then nobody's share is released.
 */
export async function refundCancelledOrder(orderId: number, actorId: number | null): Promise<"refunded" | "admin" | "nothing"> {
  const done = await inTransaction(async (client) => {
    const order = await loadCardOrder(client, orderId, true);
    if (order?.tracking_status !== "CANCELLED") return null;
    const found = await client.query(
      `SELECT * FROM card_payments WHERE order_id = $1 AND status = 'paid' AND NOT cancel_handled FOR UPDATE`,
      [orderId]
    );
    const payment = found.rows[0] as PaymentRow | undefined;
    if (!payment) return null;
    await client.query(`UPDATE card_payments SET cancel_handled = TRUE, updated_at = NOW() WHERE id = $1`, [payment.id]);
    const moved = await client.query(
      `SELECT EXISTS (SELECT 1 FROM segment_confirmations WHERE route_id = $1 AND leg_status <> 'not_started')
           OR EXISTS (SELECT 1 FROM earning_allocations WHERE card_payment_id = $2 AND (milestone_at IS NOT NULL OR status NOT IN ('waiting', 'cancelled'))) AS yes`,
      [payment.route_id, payment.id]
    );
    if (moved.rows[0].yes) return { refund: null, moved: true };
    return { refund: await refundRest(client, payment, { kind: "cancelled", reason: "the order was cancelled", created_by: actorId }), moved: false };
  });
  if (!done) return "nothing";
  if (done.moved) {
    await alertAdmins(
      orderId,
      `Decide about the money of order #${orderId}`,
      "It was cancelled after the goods had left. Open the order to see what the buyer gets back and who is still paid."
    );
    return "admin";
  }
  if (done.refund == null) return "nothing";
  await sendRefund(done.refund).catch((err) => console.error(`[refunds] refund ${done.refund} not sent yet:`, err instanceof Error ? err.message : err));
  return "refunded";
}

// ---------------------------------------------------------------------------
// Delivery code
// ---------------------------------------------------------------------------

export function newDeliveryCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

// ---------------------------------------------------------------------------
// What people see
// ---------------------------------------------------------------------------

export interface CardPaymentView {
  /** "test": no real money moved. */
  mode: StripeMode;
  state: "waiting" | "due" | "paid" | "refunded" | "closed";
  /** Why it cannot be paid yet. */
  note: string | null;
  /** The whole bill for the buyer and admins; the seller sees their own part. */
  lines: { kind: BillLine["kind"]; label: string; amount: number }[];
  total: number | null;
  paid_at: string | null;
  refunds: RefundView[];
  /** Only for the buyer, until the order is delivered. */
  delivery_code: string | null;
  /** Only for the buyer: why they cannot report a problem now, or null when they can. */
  report_blocked: string | null;
}

/** The card side of an order, or null when the order is not paid by card. */
export async function getCardPaymentView(orderId: number, viewer: "buyer" | "seller" | "admin"): Promise<CardPaymentView | null> {
  const order = await loadCardOrder(pool, orderId);
  const rows = await pool.query(`SELECT * FROM card_payments WHERE order_id = $1 AND status IN ('paid', 'stray') ORDER BY id DESC`, [orderId]);
  if (!order || (!order.card_payment && rows.rows.length === 0)) return null;
  const paid = rows.rows.find((r) => r.status === "paid") as PaymentRow | undefined;
  const latest = paid ?? (rows.rows[0] as PaymentRow | undefined);
  const reason = notDueReason(order);
  const bill = paid ? { lines: paid.lines, total_cents: paid.amount_cents, problem: null } : await buildBill(pool, order);
  const known = paid != null || reason == null;
  const own = viewer === "seller" ? bill.lines.filter((l) => l.kind === "goods") : known ? bill.lines : bill.lines.filter((l) => l.kind === "goods");
  const open = !CLOSED.has(order.tracking_status) && !order.deleted;
  const code = viewer === "buyer" && order.payment_status === "paid" && open
    ? await pool.query(`SELECT code FROM delivery_codes WHERE order_id = $1 AND used_at IS NULL`, [orderId])
    : null;
  return {
    mode: (latest ? latest.livemode : isLiveMode()) ? "live" : "test",
    state: order.payment_status === "refunded" ? "refunded" : paid ? "paid" : !open ? "closed" : reason || !getStripeGateway() ? "waiting" : "due",
    note: paid ? null : reason ?? bill.problem ?? (getStripeGateway() ? null : "Card payments are switched off on this server for now."),
    lines: own.map((l) => ({ kind: l.kind, label: l.label, amount: fromCents(l.cents) })),
    total: viewer !== "seller" && known ? fromCents(bill.total_cents) : null,
    paid_at: paid?.paid_at ? new Date(paid.paid_at).toISOString() : null,
    refunds: viewer === "seller" ? [] : await listRefunds(orderId),
    delivery_code: code?.rows[0] ? String(code.rows[0].code) : null,
    report_blocked: viewer === "buyer" ? await reportBlockedReason(orderId) : null,
  };
}

// ---------------------------------------------------------------------------
// Work that happens on its own
// ---------------------------------------------------------------------------

/** Looks at payment pages whose message from Stripe never came, and reminds buyers once. */
export async function sweepCardPayments(limit = 10): Promise<void> {
  if (!getStripeGateway()) return;
  await pool.query(
    `UPDATE card_payments SET status = 'failed', error = 'The page was never opened', updated_at = NOW()
     WHERE status = 'creating' AND created_at < NOW() - INTERVAL '5 minutes'`
  );
  const quiet = await pool.query(
    `SELECT id FROM card_payments
     WHERE livemode = $1 AND (
       (status = 'open' AND COALESCE(checked_at, created_at) < NOW() - INTERVAL '10 minutes')
       OR (status IN ('paid', 'stray') AND fee_cents IS NULL AND checked_at < NOW() - INTERVAL '10 minutes'))
     ORDER BY COALESCE(checked_at, created_at) LIMIT $2`,
    [isLiveMode(), limit]
  );
  for (const row of quiet.rows) {
    await checkPayment(Number(row.id)).catch(async (err) => {
      console.error(`[payments] check of card payment ${row.id} failed:`, err instanceof Error ? err.message : err);
      await pool.query(`UPDATE card_payments SET checked_at = NOW() WHERE id = $1`, [row.id]);
    });
  }
  const waiting = await pool.query(
    `SELECT id FROM orders
     WHERE card_payment AND payment_status = 'unpaid' AND card_due_since < NOW() - ($1 || ' hours')::interval AND card_reminded_at IS NULL
       AND tracking_status NOT IN ('CANCELLED', 'REJECTED', 'DELIVERED') AND deleted_at IS NULL
     ORDER BY card_due_since LIMIT $2`,
    [String(REMIND_AFTER_HOURS), limit]
  );
  for (const row of waiting.rows) {
    await askBuyerToPay(Number(row.id), "reminder");
    // Also when there was nothing left to ask for, so it is not looked at every minute.
    await pool.query(`UPDATE orders SET card_reminded_at = COALESCE(card_reminded_at, NOW()) WHERE id = $1`, [row.id]);
  }
  // The server stopped between cancelling an order and sending its money back.
  const cancelled = await pool.query(
    `SELECT p.order_id, o.cancelled_by FROM card_payments p JOIN orders o ON o.id = p.order_id
     WHERE p.livemode = $1 AND p.status = 'paid' AND NOT p.cancel_handled AND o.tracking_status = 'CANCELLED'
       AND o.cancelled_at < NOW() - INTERVAL '1 minute' LIMIT $2`,
    [isLiveMode(), limit]
  );
  for (const row of cancelled.rows) await refundCancelledOrder(Number(row.order_id), row.cancelled_by == null ? null : Number(row.cancelled_by));
}
