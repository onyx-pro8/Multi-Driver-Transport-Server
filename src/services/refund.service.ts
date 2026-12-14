import type { PoolClient } from "pg";
import { pool } from "../database";
import { cadText, fromCents } from "../models/payments.model";
import { inTransaction, orderTotal, postLedger, type LedgerLine } from "./ledger.service";
import { notifyOrderAudience, notifyUsers, orderLinkFor } from "./notification.service";
import { StripeCallError, getStripeGateway, isLiveMode, requireStripe, type RefundSnapshot } from "./stripeGateway.service";

/**
 * Money going back to a buyer's card.
 *
 * A refund is written down first, together with where its money comes from;
 * only then is Stripe asked to send it. Each one is sent once: when an answer
 * gets lost, Stripe is asked what happened before anything is tried again.
 *
 * Transactions that touch money lock in one order, so two of them never wait
 * for each other: the order, its card payment, the shares, then the refund.
 */

export type RefundKind = "stray" | "cancelled" | "storage" | "decision";
export type RefundStatus = "collecting" | "ready" | "sending" | "sent" | "done" | "failed";

/** After this many refusals the System Admin is told. It is still tried again now and then. */
const ALERT_AFTER = 3;

/** SQL: the buyer's bank disputes this payment, with this outcome. `payment` is a column with its table, such as `p.id`. */
const disputedSql = (payment: string, outcome: "IS NULL" | "= 'lost'") =>
  `EXISTS (SELECT 1 FROM payment_disputes d WHERE d.card_payment_id = ${payment} AND d.outcome ${outcome})`;

/** SQL: money the buyer got, gets, or is still owed. Only a refund that was dropped for a dispute does not count. */
export const countsSql = (refund: string) => `NOT (${refund}.status = 'failed' AND ${refund}.stripe_refund_id IS NULL)`;

type Db = Pick<PoolClient, "query">;

export interface NewRefund {
  card_payment_id: number;
  kind: RefundKind;
  amount_cents: number;
  reason: string;
  created_by?: number | null;
  status?: "collecting" | "ready";
}

/**
 * Writes a refund down, inside the caller's transaction, which also takes the
 * money from somewhere and puts it on "refunds to send". Refuses more than is
 * left of the payment.
 */
export async function addRefund(db: Db, input: NewRefund): Promise<number> {
  const payment = await db.query(
    `SELECT p.order_id, p.livemode, p.amount_cents,
            (SELECT COALESCE(SUM(r.amount_cents), 0) FROM refunds r WHERE r.card_payment_id = p.id AND ${countsSql("r")})::int AS going_back
     FROM card_payments p WHERE p.id = $1 FOR UPDATE OF p`,
    [input.card_payment_id]
  );
  const p = payment.rows[0];
  if (!p) throw new Error(`Card payment ${input.card_payment_id} not found`);
  if (Number(p.going_back) + input.amount_cents > Number(p.amount_cents)) {
    throw new Error(`Refund of ${input.amount_cents} cents is more than is left of card payment ${input.card_payment_id}`);
  }
  const saved = await db.query(
    `INSERT INTO refunds (card_payment_id, order_id, livemode, kind, amount_cents, reason, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      input.card_payment_id, p.order_id, p.livemode, input.kind, input.amount_cents, input.reason.slice(0, 500),
      input.status ?? "ready", input.created_by ?? null,
    ]
  );
  return Number(saved.rows[0].id);
}

/**
 * Sends one refund that is ready. Returns false when there is nothing to do
 * now. While a bank looks into the payment Stripe sends nothing back, so the
 * refund waits; once the bank has given the money back itself, it is dropped.
 */
export async function sendRefund(id: number): Promise<boolean> {
  const stripe = requireStripe();
  // "sending" for more than ten minutes: the server stopped, or Stripe's answer got lost.
  const claimed = await pool.query(
    `WITH due AS (
       SELECT id, status AS was FROM refunds
       WHERE id = $1 AND livemode = $2 AND status IN ('ready', 'sending') AND try_at <= NOW() AND NOT ${disputedSql("refunds.card_payment_id", "IS NULL")}
       FOR UPDATE
     )
     UPDATE refunds r SET status = 'sending', try_at = NOW() + INTERVAL '10 minutes', updated_at = NOW()
     FROM due, card_payments p WHERE r.id = due.id AND p.id = r.card_payment_id
     RETURNING r.*, due.was, p.charge_id, ${disputedSql("p.id", "= 'lost'")} AS lost`,
    [id, isLiveMode()]
  );
  const row = claimed.rows[0];
  if (!row) return false;
  const chargeId = String(row.charge_id);
  let attempt = Number(row.attempt);
  try {
    let sent: RefundSnapshot | null = null;
    if (row.was === "sending") {
      sent = await stripe.findRefund({ charge_id: chargeId, refund_id: id });
      // It never arrived. A new key, because the old one may repeat the lost answer.
      if (!sent) {
        attempt += 1;
        await pool.query(`UPDATE refunds SET attempt = $2 WHERE id = $1`, [id, attempt]);
      }
    }
    if (!sent && row.lost) {
      await dropRefund(id);
      return false;
    }
    sent ??= await stripe.createRefund({
      charge_id: chargeId,
      refund_id: id,
      order_id: Number(row.order_id),
      amount_cents: Number(row.amount_cents),
      key: `mdtms-refund-${id}-${attempt}`,
    });
    await recordRefund(id, sent);
    return true;
  } catch (err) {
    if (err instanceof StripeCallError && err.outcome === "refused") {
      // Refused, or already done under an earlier try.
      const earlier = await stripe.findRefund({ charge_id: chargeId, refund_id: id }).catch(() => null);
      if (earlier) {
        await recordRefund(id, earlier);
        return true;
      }
      const failed = await pool.query(
        `UPDATE refunds SET status = 'ready', attempt = attempt + 1, failures = failures + 1, error = $2,
                try_at = NOW() + (LEAST(failures + 1, 24) || ' hours')::interval, updated_at = NOW()
         WHERE id = $1 RETURNING failures`,
        [id, err.message.slice(0, 500)]
      );
      if (Number(failed.rows[0]?.failures) === ALERT_AFTER) {
        await alertAdmins(
          Number(row.order_id),
          `A refund for order #${row.order_id} is stuck`,
          `Stripe refuses to send ${cadText(Number(row.amount_cents))} back to the buyer: ${err.message}`
        );
      }
    } else {
      await pool.query(`UPDATE refunds SET error = $2, updated_at = NOW() WHERE id = $1`, [
        id,
        (err instanceof Error ? err.message : String(err)).slice(0, 500),
      ]);
    }
    throw err;
  }
}

/** The buyer's bank has given the whole payment back: what MDTMS still wanted to send covers part of that. */
async function dropRefund(id: number): Promise<void> {
  await inTransaction(async (client) => {
    const dropped = await client.query(
      `UPDATE refunds SET status = 'failed', error = 'The buyer''s bank had already given the money back', done_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'sending' RETURNING order_id, livemode, amount_cents`,
      [id]
    );
    const row = dropped.rows[0];
    if (!row) return;
    await postLedger(client, {
      reference: `refund-dropped:${id}`, kind: "refund_dropped", livemode: Boolean(row.livemode), order_id: Number(row.order_id),
      lines: [{ account: "refunds_payable", amount_cents: Number(row.amount_cents) }, { account: "dispute_losses", amount_cents: -Number(row.amount_cents) }],
    });
  });
}

/** Saves what Stripe says about a refund and moves the money in the record. */
async function recordRefund(id: number, snapshot: RefundSnapshot): Promise<void> {
  const changed = await inTransaction(async (client) => {
    await client.query(`SELECT o.id FROM orders o JOIN refunds r ON r.order_id = o.id WHERE r.id = $1 FOR UPDATE OF o`, [id]);
    const found = await client.query(`SELECT * FROM refunds WHERE id = $1 FOR UPDATE`, [id]);
    const row = found.rows[0];
    const was = String(row.status) as RefundStatus;
    const next: RefundStatus = snapshot.status === "succeeded" ? "done" : snapshot.status === "failed" ? "failed" : "sent";
    if (row.paid_otherwise || (was === next && row.stripe_refund_id === snapshot.id)) return null;
    const base = { livemode: Boolean(row.livemode), order_id: Number(row.order_id) };
    const amount = Number(row.amount_cents);
    await postLedger(client, {
      ...base, reference: `refund-sent:${id}`, kind: "refund_sent",
      lines: [{ account: "refunds_payable", amount_cents: amount }, { account: "stripe_balance", amount_cents: -amount }],
    });
    if (next === "failed") {
      // The bank sent it back: the platform has the money again and still owes it to the buyer.
      await postLedger(client, {
        ...base, reference: `refund-failed:${id}`, kind: "refund_failed", note: snapshot.failure_reason,
        lines: [{ account: "stripe_balance", amount_cents: amount }, { account: "refunds_payable", amount_cents: -amount }],
      });
    }
    await client.query(
      `UPDATE refunds SET status = $2, stripe_refund_id = $3, error = $4, updated_at = NOW(),
              done_at = CASE WHEN $2 IN ('done', 'failed') THEN COALESCE(done_at, NOW()) END
       WHERE id = $1`,
      [id, next, snapshot.id, next === "failed" ? (snapshot.failure_reason ?? "The buyer's bank refused it") : null]
    );
    await updateOrderAfterRefund(client, Number(row.card_payment_id));
    return { was, next, order_id: Number(row.order_id), amount, kind: String(row.kind) as RefundKind, reason: String(row.reason ?? "") };
  });
  if (!changed) return;
  const { was, next, order_id, amount } = changed;
  if (next === "failed") {
    await alertAdmins(
      order_id,
      `A refund for order #${order_id} failed`,
      `The buyer's bank did not take ${cadText(amount)} back. The money is in the Stripe balance again: pay the buyer another way, then say so on the order's page.`
    );
    await tellBuyer(order_id, `Your bank did not take ${cadText(amount)} back`, `Order #${order_id}: the System Admin will pay you another way and may contact you.`);
  } else if (was !== "sent") {
    await tellBuyer(
      order_id, `${cadText(amount)} is on its way back to your card`,
      `Order #${order_id}: ${changed.reason || "your payment was refunded"}. Your bank can take 5 to 10 working days to show it.`
    );
  }
}

export async function tellBuyer(orderId: number, title: string, body: string): Promise<void> {
  const order = await pool.query(`SELECT receiver_user_id FROM orders WHERE id = $1`, [orderId]);
  await notifyUsers({ user_ids: [Number(order.rows[0].receiver_user_id)], order_id: orderId, type: "payment", title, body, link: orderLinkFor("buyer", orderId) });
}

export interface RefundView {
  id: number;
  amount: number;
  reason: string | null;
  status: "on_its_way" | "done" | "failed";
  /** What happened when the bank did not take it. */
  note: string | null;
  created_at: string;
}

/** Everything that goes or went back to the buyer of an order. */
export async function listRefunds(orderId: number): Promise<RefundView[]> {
  const result = await pool.query(`SELECT * FROM refunds r WHERE r.order_id = $1 AND ${countsSql("r")} ORDER BY r.id`, [orderId]);
  return result.rows.map((r) => ({
    id: Number(r.id),
    amount: fromCents(Number(r.amount_cents)),
    reason: r.reason ?? null,
    status: r.status === "done" || r.status === "failed" ? r.status : "on_its_way",
    note: r.paid_otherwise ? `Paid another way: ${r.paid_otherwise}` : r.status === "failed" ? "The bank did not take it. The System Admin pays it another way." : null,
    created_at: new Date(r.created_at).toISOString(),
  }));
}

/** An order counts as refunded when all of its payment went back. */
export async function updateOrderAfterRefund(client: Db, cardPaymentId: number): Promise<void> {
  const result = await client.query(
    `UPDATE card_payments p
     SET refunded_cents = (SELECT COALESCE(SUM(r.amount_cents), 0) FROM refunds r WHERE r.card_payment_id = p.id AND r.status IN ('sent', 'done')),
         updated_at = NOW()
     WHERE p.id = $1 RETURNING p.order_id, p.status, p.amount_cents, p.refunded_cents`,
    [cardPaymentId]
  );
  const p = result.rows[0];
  if (!p || p.status !== "paid") return;
  const next = Number(p.refunded_cents) >= Number(p.amount_cents) ? "refunded" : "paid";
  const old = await client.query(`SELECT payment_status FROM orders WHERE id = $1`, [p.order_id]);
  const was = String(old.rows[0].payment_status);
  if (was === next) return;
  await client.query(
    `UPDATE orders SET payment_status = $2, refunded_at = CASE WHEN $2 = 'refunded' THEN NOW() END, updated_at = NOW() WHERE id = $1`,
    [p.order_id, next]
  );
  await client.query(
    `INSERT INTO order_payment_events (order_id, kind, old_value, new_value, note) VALUES ($1, 'status', $2, $3, $4)`,
    [p.order_id, was, next, next === "refunded" ? "Given back to the buyer" : "The refund did not arrive"]
  );
}

/** Stripe changed a refund. Returns it when MDTMS did not make it, otherwise null. */
export async function syncRefund(stripeRefundId: string): Promise<RefundSnapshot | null> {
  const now = await requireStripe().getRefund(stripeRefundId);
  // Stripe's message can be faster than its answer: then only the MDTMS number on the refund tells which one it is.
  const known = await pool.query(
    `SELECT r.id FROM refunds r JOIN card_payments p ON p.id = r.card_payment_id
     WHERE r.livemode = $1 AND (r.stripe_refund_id = $2 OR (r.stripe_refund_id IS NULL AND r.id = $3 AND p.charge_id = $4))
     ORDER BY r.stripe_refund_id NULLS LAST LIMIT 1`,
    [isLiveMode(), stripeRefundId, now.refund_id, now.charge_id]
  );
  if (!known.rows[0]) return now;
  await recordRefund(Number(known.rows[0].id), now);
  return null;
}

/** Refunds still to send, and ones sent some days ago whose end never arrived. */
export async function sweepRefunds(limit = 10): Promise<void> {
  if (!getStripeGateway()) return;
  const due = await pool.query(
    `SELECT id FROM refunds WHERE livemode = $1 AND status IN ('ready', 'sending') AND try_at <= NOW() AND NOT ${disputedSql("refunds.card_payment_id", "IS NULL")}
     ORDER BY try_at LIMIT $2`,
    [isLiveMode(), limit]
  );
  for (const row of due.rows) {
    await sendRefund(Number(row.id)).catch((err) => console.error(`[refunds] refund ${row.id} not sent:`, err instanceof Error ? err.message : err));
  }
  const quiet = await pool.query(
    `UPDATE refunds SET try_at = NOW() + INTERVAL '1 day'
     WHERE id IN (SELECT id FROM refunds WHERE livemode = $1 AND status = 'sent' AND try_at <= NOW() ORDER BY try_at LIMIT $2)
     RETURNING stripe_refund_id`,
    [isLiveMode(), limit]
  );
  for (const row of quiet.rows) {
    await syncRefund(String(row.stripe_refund_id)).catch((err) =>
      console.error(`[refunds] check of ${row.stripe_refund_id} failed:`, err instanceof Error ? err.message : err)
    );
  }
}

/**
 * Takes back everything that is left of a payment and sends it to the buyer:
 * from each person's share that was not released, storage nobody used, and the
 * platform's own fee. Returns the refund's number, or null when nothing is left.
 */
export async function refundRest(
  db: Db,
  payment: { id: number; order_id: number; livemode: boolean },
  why: { kind: RefundKind; reason: string; created_by?: number | null }
): Promise<number | null> {
  const shares = await db.query(
    `SELECT id, kind, status, payee_user_id, amount_cents - unused_cents - refunded_cents AS rest
     FROM earning_allocations WHERE card_payment_id = $1 AND status IN ('waiting', 'ready') ORDER BY id FOR UPDATE`,
    [payment.id]
  );
  const lines: LedgerLine[] = [];
  for (const s of shares.rows) {
    const rest = Number(s.rest);
    lines.push(
      s.kind === "storage" && s.status === "waiting"
        ? { account: "storage_held", amount_cents: rest }
        : { account: "payee_pending", user_id: Number(s.payee_user_id), amount_cents: rest }
    );
  }
  await db.query(
    `UPDATE earning_allocations SET refunded_cents = amount_cents - unused_cents, status = 'cancelled', updated_at = NOW()
     WHERE card_payment_id = $1 AND status IN ('waiting', 'ready')`,
    [payment.id]
  );
  // Income is a minus in the record.
  lines.push({ account: "platform_revenue", amount_cents: -(await orderTotal(db, payment, "platform_revenue")) });
  const total = lines.reduce((sum, l) => sum + l.amount_cents, 0);
  if (total <= 0) return null;
  const id = await addRefund(db, { card_payment_id: payment.id, amount_cents: total, ...why });
  await postLedger(db, {
    reference: `refund:${id}`, kind: "refund", livemode: payment.livemode, order_id: payment.order_id, note: why.reason,
    lines: [...lines, { account: "refunds_payable", amount_cents: -total }],
  });
  return id;
}

export async function alertAdmins(orderId: number, title: string, body: string): Promise<void> {
  await notifyOrderAudience({ order_id: orderId, type: "payment", title, body, include_admins: true });
}
