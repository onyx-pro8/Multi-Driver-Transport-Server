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

type Handler = (event: StripeEventInfo) => Promise<unknown>;

const payment: Handler = async ({ object_id }) => object_id && checkPaymentBySession(object_id);
const refund: Handler = async ({ object_id }) => object_id && syncAnyRefund(object_id);
const dispute: Handler = async ({ object_id }) => object_id && syncDispute(object_id);
const payoutAccount: Handler = async ({ account, object_id }) => {
  const id = account ?? object_id;
  if (id) await syncPayoutAccount(id);
};
// Without an account it is the platform's own payout to its bank.
const payout: Handler = async ({ account, object_id }) => account && object_id && syncPayout(account, object_id);

/**
 * The messages MDTMS listens to, by the webhook endpoint at Stripe that has to
 * send them: one for events on the platform's own account, one for events on
 * connected accounts. The Setup page shows the System Admin these names.
 */
export const STRIPE_EVENTS: Record<"account" | "connect", Record<string, Handler>> = {
  account: {
    "checkout.session.completed": payment,
    "checkout.session.async_payment_succeeded": payment,
    "checkout.session.async_payment_failed": payment,
    "checkout.session.expired": payment,
    "refund.created": refund,
    "refund.updated": refund,
    "refund.failed": refund,
    "charge.dispute.created": dispute,
    "charge.dispute.updated": dispute,
    "charge.dispute.closed": dispute,
    "charge.dispute.funds_withdrawn": dispute,
    "charge.dispute.funds_reinstated": dispute,
  },
  connect: {
    "account.updated": payoutAccount,
    "account.external_account.created": payoutAccount,
    "account.external_account.updated": payoutAccount,
    "account.external_account.deleted": payoutAccount,
    "account.application.deauthorized": async ({ account }) => account && closePayoutAccount(account),
    "payout.created": payout,
    "payout.updated": payout,
    "payout.paid": payout,
    "payout.failed": payout,
    "payout.canceled": payout,
  },
};

const HANDLERS = new Map(Object.values(STRIPE_EVENTS).flatMap((events) => Object.entries(events)));

async function handle(event: StripeEventInfo): Promise<void> {
  await HANDLERS.get(event.type)?.(event);
}
