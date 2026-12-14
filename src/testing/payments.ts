import assert from "node:assert/strict";
import { pool } from "../database";
import { startCardPayment } from "../services/cardPayment.service";
import { accountTotals } from "../services/ledger.service";
import { startPayoutRegistration } from "../services/payoutAccount.service";
import { updatePaymentSettings } from "../services/paymentSettings.service";
import { processStripeEvent, receiveStripeEvent } from "../services/stripeEvents.service";
import type { Market } from "./market";
import type { StripeStandIn } from "./stripeStandIn";

/** Tools for tests that move money at the stand-in for Stripe. */

/** Hands MDTMS every message the stand-in sent since the last time. */
export async function deliverMessages(stripe: StripeStandIn): Promise<void> {
  for (let batch = stripe.takeMessages(); batch.length > 0; batch = stripe.takeMessages()) {
    for (const message of batch) {
      const id = await receiveStripeEvent(Buffer.from(message.payload), message.signature);
      if (id) await processStripeEvent(id);
    }
  }
}

/** Registers somebody on Stripe's page, and Stripe accepts them. Returns their Stripe account. */
export async function register(stripe: StripeStandIn, userId: number): Promise<string> {
  await startPayoutRegistration(userId, true);
  const found = await pool.query(`SELECT stripe_account_id FROM payout_accounts WHERE user_id = $1 AND NOT livemode`, [userId]);
  const account = String(found.rows[0].stripe_account_id);
  stripe.finishRegistration(account);
  await deliverMessages(stripe);
  return account;
}

/** Cards are on with a platform fee of 10%, and everybody who earns something is registered. */
export async function openForCards(stripe: StripeStandIn, m: Market): Promise<void> {
  await updatePaymentSettings({ card_payments: true, platform_fee_percent: 10, platform_fee_fixed: 0, payouts_required: false });
  for (const id of [m.seller, ...m.drivers, m.pitstop]) await register(stripe, id);
}

/** The payment page's number at the stand-in. */
export async function openPage(orderId: number, buyerId: number): Promise<string> {
  const started = await startCardPayment(orderId, buyerId);
  assert.ok("url" in started, "a payment page opens");
  return started.url.split("/").pop()!;
}

/** The buyer pays on Stripe's page and Stripe tells MDTMS. Returns the charge. */
export async function payByCard(stripe: StripeStandIn, orderId: number, buyerId: number): Promise<string> {
  const charge = stripe.pay(await openPage(orderId, buyerId));
  await deliverMessages(stripe);
  return charge;
}

/** What the money record says about one order: the total of each account, in cents, without the ones at zero. */
export async function orderBooks(orderId: number): Promise<Record<string, number>> {
  const result = await pool.query(
    `SELECT e.account, SUM(e.amount_cents)::int AS cents
     FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
     WHERE t.order_id = $1 GROUP BY e.account HAVING SUM(e.amount_cents) <> 0 ORDER BY e.account`,
    [orderId]
  );
  return Object.fromEntries(result.rows.map((r) => [String(r.account), Number(r.cents)]));
}

/** The money record says the same as Stripe about the platform's balance. */
export async function assertBooksMatch(stripe: StripeStandIn): Promise<void> {
  const totals = await accountTotals(false);
  assert.equal(totals.stripe_balance, stripe.platform.available + stripe.platform.pending, "the money record matches Stripe's balance");
}
