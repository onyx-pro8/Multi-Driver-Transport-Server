import { pool } from "../database";
import { cadText } from "../models/payments.model";
import { inTransaction, postLedger } from "./ledger.service";
import { addHold, tellLifted, tellPayees } from "./orderHold.service";
import { dayText } from "./payoutAccount.service";
import { alertAdmins, syncRefund } from "./refund.service";
import { getStripeGateway, isLiveMode, requireStripe } from "./stripeGateway.service";

/**
 * Money that leaves without MDTMS asking for it: the buyer's bank disputes a
 * payment, or somebody gives it back on Stripe's own website. Either way the
 * money of the order that is not released yet waits for the System Admin.
 */

const REASONS: Record<string, string> = {
  fraudulent: "the card's owner says they did not make this payment",
  unrecognized: "the card's owner does not recognise this payment",
  product_not_received: "the buyer says the goods did not arrive",
  product_unacceptable: "the buyer says the goods were damaged or not as described",
  duplicate: "the buyer says they paid twice",
  credit_not_processed: "the buyer says they were promised their money back",
};
export const disputeReasonText = (reason: string | null): string => (reason ? REASONS[reason] : undefined) ?? "the bank gave no clear reason";

/** Reads a dispute from Stripe and saves how it stands. Disputes about payments that are not from MDTMS are left alone. */
export async function syncDispute(stripeDisputeId: string): Promise<void> {
  const now = await requireStripe().getDispute(stripeDisputeId);
  const found = await pool.query(`SELECT id, order_id, livemode FROM card_payments WHERE charge_id = $1 AND livemode = $2`, [now.charge_id, isLiveMode()]);
  const payment = found.rows[0];
  if (!payment) return;
  const orderId = Number(payment.order_id);
  const base = { livemode: Boolean(payment.livemode), order_id: orderId };
  // "warning_closed": the bank only asked, and no money was taken.
  const outcome = now.status === "lost" ? "lost" : now.status === "won" || now.status === "warning_closed" ? "won" : null;
  const why = disputeReasonText(now.reason);

  const news = await inTransaction(async (client) => {
    await client.query(`SELECT id FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
    const known = (await client.query(`SELECT outcome FROM payment_disputes WHERE stripe_dispute_id = $1 FOR UPDATE`, [now.id])).rows[0];
    await client.query(
      `INSERT INTO payment_disputes (stripe_dispute_id, card_payment_id, order_id, livemode, amount_cents, reason, status, outcome, answer_by, closed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $8::text IS NOT NULL THEN NOW() END)
       ON CONFLICT (stripe_dispute_id) DO UPDATE SET amount_cents = EXCLUDED.amount_cents, reason = EXCLUDED.reason, status = EXCLUDED.status,
         outcome = EXCLUDED.outcome, answer_by = EXCLUDED.answer_by, checked_at = NOW(),
         closed_at = CASE WHEN EXCLUDED.outcome IS NOT NULL THEN COALESCE(payment_disputes.closed_at, NOW()) END`,
      [now.id, payment.id, orderId, base.livemode, now.amount_cents, now.reason || null, now.status, outcome, now.evidence_due_by]
    );
    for (const m of now.movements) {
      await postLedger(client, {
        ...base, reference: `dispute:${m.id}`, kind: "dispute", note: why,
        lines: [
          { account: "stripe_balance", amount_cents: m.amount_cents - m.fee_cents },
          { account: "disputes_open", amount_cents: -m.amount_cents },
          { account: "stripe_fees", amount_cents: m.fee_cents },
        ],
      });
    }
    if (!known && outcome !== "won") {
      await addHold(client, { order_id: orderId, kind: "dispute", reference: now.id, reason: `The buyer's bank disputes the payment: ${why}.` });
    }
    if (known?.outcome || !outcome) return known ? null : "opened";
    if (outcome === "lost") {
      const taken = -now.movements.reduce((sum, m) => sum + m.amount_cents, 0);
      await postLedger(client, {
        ...base, reference: `dispute-lost:${now.id}`, kind: "dispute_lost", note: why,
        lines: [{ account: "dispute_losses", amount_cents: taken }, { account: "disputes_open", amount_cents: -taken }],
      });
    } else {
      await client.query(
        `UPDATE order_holds SET lifted_at = NOW(), lift_note = 'The bank decided for MDTMS' WHERE kind = 'dispute' AND reference = $1 AND lifted_at IS NULL`,
        [now.id]
      );
    }
    return outcome;
  });

  const amount = cadText(now.amount_cents);
  if (news === "opened") {
    const by = now.evidence_due_by ? ` before ${dayText(now.evidence_due_by)}` : "";
    await alertAdmins(
      orderId, `The buyer's bank disputes order #${orderId}`,
      `${amount} is at stake: ${why}. Answer on Stripe's website${by}, MDTMS cannot do that for you. The money of this order that is not released yet waits.`
    );
    await tellPayees(orderId, `Money of order #${orderId} is on hold`, "The buyer's bank disputes the payment. Banks can take weeks to decide. The System Admin may ask you about this order.");
  } else if (news === "lost") {
    await alertAdmins(
      orderId, `Order #${orderId}: the bank decided for the buyer`,
      `${amount} is gone for good. Open the order to decide who is still paid.`
    );
  } else if (news === "won") {
    await alertAdmins(orderId, `Order #${orderId}: the bank decided for MDTMS`, `The dispute about ${amount} is over and the money of this order is free again.`);
    await tellLifted(orderId, null, "");
  }
}

/** Stripe changed a refund: one MDTMS made, or one somebody made on Stripe's own website. */
export async function syncAnyRefund(stripeRefundId: string): Promise<void> {
  const other = await syncRefund(stripeRefundId);
  if (!other || other.status === "failed") return;
  const added = await inTransaction(async (client) => {
    // The order first, like everything that moves money.
    const order = await client.query(
      `SELECT o.id FROM orders o JOIN card_payments p ON p.order_id = o.id WHERE p.charge_id = $1 AND p.livemode = $2 FOR UPDATE OF o`,
      [other.charge_id, isLiveMode()]
    );
    if (!order.rows[0]) return null;
    const orderId = Number(order.rows[0].id);
    const saved = await client.query(
      `INSERT INTO refunds (card_payment_id, order_id, livemode, kind, amount_cents, reason, status, stripe_refund_id, try_at)
       SELECT id, order_id, livemode, 'decision', $2, 'your payment was refunded', 'sending', $1, NOW() + INTERVAL '10 minutes'
       FROM card_payments WHERE charge_id = $3 AND livemode = $4
       ON CONFLICT (stripe_refund_id) DO NOTHING RETURNING id`,
      [other.id, other.amount_cents, other.charge_id, isLiveMode()]
    );
    if (!saved.rows[0]) return null;
    await postLedger(client, {
      reference: `refund:${saved.rows[0].id}`, kind: "refund", livemode: isLiveMode(), order_id: orderId, note: "Made on Stripe's website",
      lines: [{ account: "refund_losses", amount_cents: other.amount_cents }, { account: "refunds_payable", amount_cents: -other.amount_cents }],
    });
    const open = await client.query(`SELECT 1 FROM earning_allocations WHERE order_id = $1 AND status IN ('waiting', 'ready') LIMIT 1`, [orderId]);
    if (open.rows[0]) {
      await addHold(client, {
        order_id: orderId, kind: "admin", reference: `refund:${other.id}`,
        reason: `${cadText(other.amount_cents)} was given back to the buyer on Stripe's website. Decide who is still paid.`,
      });
    }
    return { orderId, held: Boolean(open.rows[0]) };
  });
  if (!added) return;
  await syncRefund(stripeRefundId);
  await alertAdmins(
    added.orderId, `Order #${added.orderId} was refunded on Stripe's website`,
    `${cadText(other.amount_cents)} went back to the buyer, and MDTMS counts it as paid by the platform.${added.held ? " The rest of the order's money waits until you decide who is still paid." : ""} Next time use the order's page in MDTMS.`
  );
}

/** Open disputes are looked at once a day, in case one of Stripe's messages never arrived. */
export async function sweepDisputes(limit = 5): Promise<void> {
  if (!getStripeGateway()) return;
  const due = await pool.query(
    `UPDATE payment_disputes SET checked_at = NOW()
     WHERE id IN (SELECT id FROM payment_disputes WHERE livemode = $1 AND outcome IS NULL AND checked_at < NOW() - INTERVAL '1 day' ORDER BY checked_at LIMIT $2)
     RETURNING stripe_dispute_id`,
    [isLiveMode(), limit]
  );
  for (const row of due.rows) {
    await syncDispute(String(row.stripe_dispute_id)).catch((err) =>
      console.error(`[payments] check of dispute ${row.stripe_dispute_id} failed:`, err instanceof Error ? err.message : err)
    );
  }
}
