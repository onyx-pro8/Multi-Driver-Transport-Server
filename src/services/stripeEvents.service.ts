import { pool } from "../database";
import { checkPaymentBySession } from "./cardPayment.service";
import { syncAnyRefund, syncDispute } from "./dispute.service";
import { syncPayout } from "./payout.service";
import { closePayoutAccount, syncPayoutAccount } from "./payoutAccount.service";
import { getStripeGateway, requireStripe, type StripeEventInfo } from "./stripeGateway.service";

/**
 * Messages from Stripe ("webhooks"). Each one is stored first and answered at
 * once; the work happens afterwards and is tried again if it fails. Stripe may
 * send a message twice or out of order, so a message only says what to look
 * at: the current state is always read from Stripe itself.
 */

export const MAX_ATTEMPTS = 12;

/** Saves a message whose signature is right. Returns null when it needs no work. */
export async function receiveStripeEvent(rawBody: Buffer, signature: string): Promise<string | null> {
  const gateway = requireStripe();
  const event = gateway.readEvent(rawBody, signature);
  // Stripe also sends test messages to live addresses; they are never ours.
  if (event.livemode !== (gateway.mode === "live")) return null;
  const saved = await pool.query(
    `INSERT INTO stripe_events (id, type, livemode, account, object_id, happened_at)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [event.id, event.type, event.livemode, event.account, event.object_id, event.created]
  );
  return saved.rows[0] ? event.id : null;
}

/** Does the work one message asks for. Returns false when it was already done, or is being done. */
export async function processStripeEvent(id: string): Promise<boolean> {
  const claimed = await pool.query(
    `UPDATE stripe_events SET status = 'working', attempts = attempts + 1, try_at = NOW() + INTERVAL '5 minutes'
     WHERE id = $1 AND (status IN ('waiting', 'failed') OR (status = 'working' AND try_at < NOW()))
     RETURNING *`,
    [id]
  );
  const row = claimed.rows[0];
  if (!row) return false;
  try {
    await handle({
      id: String(row.id),
      type: String(row.type),
      livemode: Boolean(row.livemode),
      account: row.account ?? null,
      object_id: row.object_id ?? null,
      created: new Date(row.happened_at),
    });
    await pool.query(`UPDATE stripe_events SET status = 'done', done_at = NOW(), error = NULL WHERE id = $1`, [id]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[stripe] message ${id} (${row.type}) failed:`, message);
    // 1, 2, 4 ... minutes later, up to 6 hours apart.
    const wait = Math.min(2 ** (Number(row.attempts) - 1), 360);
    await pool.query(
      `UPDATE stripe_events SET status = 'failed', error = $2, try_at = NOW() + ($3 || ' minutes')::interval WHERE id = $1`,
      [id, message.slice(0, 500), String(wait)]
    );
  }
  return true;
}

/** Messages that failed, or that arrived just before a restart. */
export async function sweepStripeEvents(limit = 25): Promise<number> {
  if (!getStripeGateway()) return 0;
  const due = await pool.query(
    `SELECT id FROM stripe_events
     WHERE status <> 'done' AND attempts < $1 AND try_at < NOW() AND received_at < NOW() - INTERVAL '30 seconds'
     ORDER BY received_at LIMIT $2`,
    [MAX_ATTEMPTS, limit]
  );
  for (const row of due.rows) await processStripeEvent(String(row.id));
  return due.rows.length;
}

async function handle(event: StripeEventInfo): Promise<void> {
  switch (event.type) {
    case "account.updated":
    case "account.external_account.created":
    case "account.external_account.updated":
    case "account.external_account.deleted": {
      const id = event.account ?? event.object_id;
      if (id) await syncPayoutAccount(id);
      return;
    }
    case "account.application.deauthorized":
      if (event.account) await closePayoutAccount(event.account);
      return;
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed":
    case "checkout.session.expired":
      if (event.object_id) await checkPaymentBySession(event.object_id);
      return;
    case "refund.created":
    case "refund.updated":
    case "refund.failed":
      if (event.object_id) await syncAnyRefund(event.object_id);
      return;
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed":
    case "charge.dispute.funds_withdrawn":
    case "charge.dispute.funds_reinstated":
      if (event.object_id) await syncDispute(event.object_id);
      return;
    case "payout.created":
    case "payout.updated":
    case "payout.paid":
    case "payout.failed":
    case "payout.canceled":
      // Without an account it is the platform's own payout to its bank.
      if (event.account && event.object_id) await syncPayout(event.account, event.object_id);
      return;
    default:
      return;
  }
}
