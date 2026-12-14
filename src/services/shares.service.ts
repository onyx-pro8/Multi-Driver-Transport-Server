import type { PoolClient } from "pg";
import { pool } from "../database";
import { cadText, toCents } from "../models/payments.model";
import { inTransaction, postLedger, type LedgerLine } from "./ledger.service";
import { notifyUsers } from "./notification.service";
import { addHold, onHoldSql } from "./orderHold.service";
import { getPaymentSettings } from "./paymentSettings.service";
import { payoutActiveSql } from "./payoutAccount.service";
import { addRefund, alertAdmins, sendRefund } from "./refund.service";
import { StripeCallError, getStripeGateway, isLiveMode, requireStripe } from "./stripeGateway.service";

/**
 * Each person's share of a card payment: when it is earned, and when it is
 * released to their own Stripe account.
 *
 *  - A job counts as done when somebody else proves it: the next driver takes
 *    the package, the Pit-Stop checks it in, or the buyer has the goods.
 *  - Drivers and Pit-Stops are then paid on their own, without waiting for the
 *    rest of the order. The seller is paid after the delivery.
 *  - Every share waits a while first (admin settings), so a problem can still
 *    be reported. A hold keeps it until the System Admin lifts it.
 */

type Db = Pick<PoolClient, "query">;

const ALERT_AFTER = 3;

export interface LegState {
  segment_index: number;
  driver_id: number;
  started: boolean;
}
export interface BookingState {
  id: number;
  handover_index: number;
  status: string;
  fee_cents: number;
}

/** Whether a driver's leg is finished. Their own tap alone is never enough. */
export function legResult(index: number, legs: LegState[], bookings: BookingState[], delivered: boolean): "done" | "open" | "never_started" {
  const own = legs.find((l) => l.segment_index === index);
  if (!own?.started) return delivered ? "never_started" : "open";
  if (delivered) return "done";
  // One driver may do several legs in a row: the proof comes where the package leaves their hands.
  const next = legs.find((l) => l.segment_index > index && l.driver_id !== own.driver_id);
  if (!next) return "open";
  if (next.started) return "done";
  const before = legs.filter((l) => l.segment_index < next.segment_index).pop()!;
  const stored = bookings.some((b) => b.handover_index === before.segment_index && ["stored", "released"].includes(b.status));
  return stored ? "done" : "open";
}

/**
 * What a Pit-Stop earned from storage paid in advance, or null while that is
 * not known. Never more than the buyer paid for; 0 when it was not needed.
 */
export function storageResult(paidCents: number, booking: BookingState | undefined, delivered: boolean): number | null {
  if (!booking) return delivered ? 0 : null;
  if (booking.status === "released") return Math.min(booking.fee_cents, paidCents);
  if (booking.status === "not_needed" || booking.status === "cancelled") return 0;
  return delivered && booking.status === "reserved" ? 0 : null;
}

/**
 * Looks at how far an order is and marks the shares that are earned now. Safe
 * to call at any time and as often as wanted.
 */
export async function settleOrder(orderId: number): Promise<void> {
  const refund = await inTransaction(async (client) => {
    const order = (await client.query(`SELECT tracking_status FROM orders WHERE id = $1 FOR UPDATE`, [orderId])).rows[0];
    const payment = (
      await client.query(
        `UPDATE card_payments SET shares_checked_at = NOW() WHERE order_id = $1 AND status = 'paid' AND livemode = $2 RETURNING id, livemode, route_id`,
        [orderId, isLiveMode()]
      )
    ).rows[0];
    // After a cancel the System Admin decides who is still paid.
    if (!payment || order.tracking_status === "CANCELLED") return null;
    const shares = await client.query(
      `SELECT * FROM earning_allocations WHERE card_payment_id = $1 AND status = 'waiting' ORDER BY id FOR UPDATE`,
      [payment.id]
    );
    if (shares.rows.length === 0) return null;

    const delivered = order.tracking_status === "DELIVERED";
    const { legs, bookings } = await loadJourney(client, payment.route_id);
    const settings = await getPaymentSettings();
    const base = { livemode: Boolean(payment.livemode), order_id: orderId };

    for (const s of shares.rows) {
      const net = Number(s.amount_cents) - Number(s.refunded_cents);
      if (s.kind === "goods") {
        if (delivered) await markEarned(client, Number(s.id), settings.seller_hold_hours);
      } else if (s.kind === "transport") {
        const result = legResult(Number(s.segment_index), legs, bookings, delivered);
        if (result === "open") continue;
        await markEarned(client, Number(s.id), settings.service_hold_hours);
        if (result === "never_started") {
          await addHold(client, {
            order_id: orderId, allocation_id: Number(s.id), kind: "leg", reference: `share:${s.id}`,
            reason: `${s.label}: the order was delivered, but this driver never marked the goods as with them.`,
          });
        }
      } else {
        const used = storageResult(net, bookings.find((b) => b.id === Number(s.booking_id)), delivered);
        if (used == null) continue;
        await client.query(`UPDATE earning_allocations SET unused_cents = $2 WHERE id = $1`, [s.id, net - used]);
        await postLedger(client, {
          ...base, reference: `storage-used:${s.id}`, kind: "storage_used",
          lines: [{ account: "storage_held", amount_cents: used }, { account: "payee_pending", user_id: Number(s.payee_user_id), amount_cents: -used }],
        });
        if (used > 0) await markEarned(client, Number(s.id), settings.service_hold_hours);
        else await client.query(`UPDATE earning_allocations SET status = 'cancelled', updated_at = NOW() WHERE id = $1`, [s.id]);
      }
    }
    return delivered ? returnUnusedStorage(client, { id: Number(payment.id), ...base }) : null;
  });
  if (refund != null) {
    await sendRefund(refund).catch((err) => console.error(`[refunds] refund ${refund} not sent yet:`, err instanceof Error ? err.message : err));
  }
}

/** For the places where an order moves on: a problem here never stops them, and the sweeper looks again. */
export async function noteProgress(orderId: number): Promise<void> {
  await settleOrder(orderId).catch((err) => console.error(`[payments] shares of order ${orderId} not worked out yet:`, err));
}

/** Where the package has been, from the route the buyer paid for. */
async function loadJourney(db: Db, routeId: number | null): Promise<{ legs: LegState[]; bookings: BookingState[] }> {
  if (routeId == null) return { legs: [], bookings: [] };
  const legs = await db.query(
    `SELECT sc.segment_index, sc.transporter_id, c.leg_status FROM route_segment_costs sc
     LEFT JOIN segment_confirmations c ON c.segment_id = sc.id WHERE sc.route_id = $1 ORDER BY sc.segment_index`,
    [routeId]
  );
  const bookings = await db.query(`SELECT id, handover_index, status, fee FROM pitstop_bookings WHERE route_id = $1`, [routeId]);
  return {
    legs: legs.rows.map((r) => ({
      segment_index: Number(r.segment_index), driver_id: Number(r.transporter_id), started: r.leg_status != null && r.leg_status !== "not_started",
    })),
    bookings: bookings.rows.map((r) => ({
      id: Number(r.id), handover_index: Number(r.handover_index), status: String(r.status), fee_cents: toCents(r.fee),
    })),
  };
}

async function markEarned(db: Db, shareId: number, holdHours: number): Promise<void> {
  await db.query(
    `UPDATE earning_allocations SET status = 'ready', milestone_at = NOW(), eligible_at = NOW() + ($2 || ' hours')::interval, updated_at = NOW() WHERE id = $1`,
    [shareId, String(holdHours)]
  );
}

/** Once every storage of a delivered order is closed, the buyer gets back what was not used. */
async function returnUnusedStorage(client: Db, payment: { id: number; order_id: number; livemode: boolean }): Promise<number | null> {
  const storage = await client.query(
    `SELECT COALESCE(SUM(unused_cents), 0)::int AS unused, bool_or(status = 'waiting') AS open,
            EXISTS (SELECT 1 FROM refunds WHERE card_payment_id = $1 AND kind = 'storage') AS done
     FROM earning_allocations WHERE card_payment_id = $1 AND kind = 'storage'`,
    [payment.id]
  );
  const { unused, open, done } = storage.rows[0];
  if (open || done || Number(unused) <= 0) return null;
  const id = await addRefund(client, { card_payment_id: payment.id, kind: "storage", amount_cents: Number(unused), reason: "storage that was paid for but not needed" });
  await postLedger(client, {
    reference: `refund:${id}`, kind: "refund", livemode: payment.livemode, order_id: payment.order_id, note: "Unused storage",
    lines: [{ account: "storage_held", amount_cents: Number(unused) }, { account: "refunds_payable", amount_cents: -Number(unused) }],
  });
  return id;
}

// ---------------------------------------------------------------------------
// Releasing a share
// ---------------------------------------------------------------------------

/** SQL: this share (alias a, its order o, its card payment p) may go to its owner now. */
const mayReleaseSql = () =>
  `a.eligible_at <= NOW() AND (o.tracking_status <> 'CANCELLED' OR p.decided_at IS NOT NULL)
   AND NOT ${onHoldSql("a")} AND ${payoutActiveSql("a.payee_user_id")}`;

/** Moves one share to its owner's Stripe account. Returns false when it cannot go now. */
export async function releaseShare(id: number): Promise<boolean> {
  const stripe = requireStripe();
  // "releasing" for more than ten minutes: the server stopped, or Stripe's answer got lost.
  const claimed = await pool.query(
    `WITH due AS (
       SELECT a.id, a.status AS was, ${mayReleaseSql()} AS free
       FROM earning_allocations a JOIN orders o ON o.id = a.order_id JOIN card_payments p ON p.id = a.card_payment_id
       WHERE a.id = $1 AND a.livemode = $2 AND COALESCE(a.try_at, NOW()) <= NOW()
         AND (a.status = 'releasing' OR (a.status = 'ready' AND ${mayReleaseSql()}))
       FOR UPDATE OF a
     )
     UPDATE earning_allocations a
     SET status = 'releasing', try_at = NOW() + INTERVAL '10 minutes', updated_at = NOW(),
         account_id = CASE WHEN due.was = 'releasing' THEN a.account_id ELSE pa.stripe_account_id END
     FROM due, card_payments p, payout_accounts pa
     WHERE a.id = due.id AND p.id = a.card_payment_id AND pa.user_id = a.payee_user_id AND pa.livemode = a.livemode
     RETURNING a.*, due.was, due.free, p.charge_id`,
    [id, isLiveMode()]
  );
  const row = claimed.rows[0];
  if (!row) return false;
  const orderId = Number(row.order_id);
  const amount = Number(row.amount_cents) - Number(row.unused_cents) - Number(row.refunded_cents);
  let attempt = Number(row.attempt);
  const findEarlier = () => stripe.findTransfer({ order_id: orderId, allocation_id: id });
  try {
    let transfer: { id: string } | null = null;
    if (row.was === "releasing") {
      transfer = await findEarlier();
      if (!transfer) {
        // It never arrived. A new key, because the old one may repeat the lost answer.
        attempt += 1;
        await pool.query(
          `UPDATE earning_allocations SET attempt = $2, status = CASE WHEN $3 THEN 'releasing' ELSE 'ready' END, try_at = CASE WHEN $3 THEN try_at END WHERE id = $1`,
          [id, attempt, Boolean(row.free)]
        );
        if (!row.free) return false;
      }
    }
    transfer ??= await stripe.createTransfer({
      allocation_id: id,
      order_id: orderId,
      account_id: String(row.account_id),
      charge_id: String(row.charge_id),
      amount_cents: amount,
      description: `MDTMS order #${orderId}, ${row.label}`,
      key: `mdtms-transfer-${id}-${attempt}`,
    });
    await recordRelease(id, transfer.id);
    return true;
  } catch (err) {
    if (err instanceof StripeCallError && err.outcome === "refused") {
      // Refused, or already done under an earlier try.
      const earlier = await findEarlier().catch(() => null);
      if (earlier) {
        await recordRelease(id, earlier.id);
        return true;
      }
      const failed = await pool.query(
        `UPDATE earning_allocations SET status = 'ready', attempt = attempt + 1, failures = failures + 1, error = $2,
                try_at = NOW() + (LEAST(failures + 1, 24) || ' hours')::interval, updated_at = NOW()
         WHERE id = $1 RETURNING failures`,
        [id, err.message.slice(0, 500)]
      );
      if (Number(failed.rows[0]?.failures) === ALERT_AFTER) {
        await alertAdmins(orderId, `Money for order #${orderId} is stuck`, `Stripe refuses to move ${cadText(amount)} (${row.label}): ${err.message}`);
      }
    } else {
      await pool.query(`UPDATE earning_allocations SET error = $2, try_at = NOW() + INTERVAL '10 minutes', updated_at = NOW() WHERE id = $1`, [
        id,
        (err instanceof Error ? err.message : String(err)).slice(0, 500),
      ]);
    }
    throw err;
  }
}

async function recordRelease(id: number, transferId: string): Promise<void> {
  const done = await inTransaction(async (client) => {
    await client.query(`SELECT o.id FROM orders o JOIN earning_allocations a ON a.order_id = o.id WHERE a.id = $1 FOR UPDATE OF o`, [id]);
    const saved = await client.query(
      `UPDATE earning_allocations SET status = 'released', transfer_id = $2, released_at = NOW(), error = NULL, updated_at = NOW()
       WHERE id = $1 AND status = 'releasing' RETURNING *, amount_cents - unused_cents - refunded_cents AS net`,
      [id, transferId]
    );
    const row = saved.rows[0];
    if (!row) return null;
    const net = Number(row.net);
    const user_id = Number(row.payee_user_id);
    const lines: LedgerLine[] = [
      { account: "payee_pending", user_id, amount_cents: net },
      { account: "payee_available", user_id, amount_cents: -net },
      { account: "connected_balance", amount_cents: net },
      { account: "stripe_balance", amount_cents: -net },
    ];
    await postLedger(client, { reference: `release:${id}`, kind: "release", livemode: Boolean(row.livemode), order_id: Number(row.order_id), lines });
    return { user_id, net, order_id: Number(row.order_id), label: String(row.label) };
  });
  if (!done) return;
  await notifyUsers({
    user_ids: [done.user_id], order_id: done.order_id, type: "payment", link: "/payouts",
    title: `${cadText(done.net)} from order #${done.order_id} is available`,
    body: `${done.label}. It goes to your bank with the next payout, or when you withdraw it.`,
  });
}

/** Jobs whose end went unnoticed, and shares whose time has come. */
export async function sweepShares(limit = 25): Promise<void> {
  if (!getStripeGateway()) return;
  const unchecked = await pool.query(
    `SELECT p.order_id FROM card_payments p
     WHERE p.livemode = $1 AND p.status = 'paid' AND COALESCE(p.shares_checked_at, p.paid_at) < NOW() - INTERVAL '10 minutes'
       AND EXISTS (SELECT 1 FROM earning_allocations a WHERE a.card_payment_id = p.id AND a.status = 'waiting')
     ORDER BY COALESCE(p.shares_checked_at, p.paid_at) LIMIT $2`,
    [isLiveMode(), limit]
  );
  for (const row of unchecked.rows) await settleOrder(Number(row.order_id));
  const due = await pool.query(
    `SELECT a.id FROM earning_allocations a JOIN orders o ON o.id = a.order_id JOIN card_payments p ON p.id = a.card_payment_id
     WHERE a.livemode = $1 AND COALESCE(a.try_at, NOW()) <= NOW() AND (a.status = 'releasing' OR (a.status = 'ready' AND ${mayReleaseSql()}))
     ORDER BY a.eligible_at LIMIT $2`,
    [isLiveMode(), limit]
  );
  for (const row of due.rows) {
    await releaseShare(Number(row.id)).catch((err) =>
      console.error(`[payments] share ${row.id} not released:`, err instanceof Error ? err.message : err)
    );
  }
}
