import { pool } from "../database";
import { cadText, fromCents } from "../models/payments.model";
import { disputeReasonText } from "./dispute.service";
import { accountTotals } from "./ledger.service";
import { dayText, payoutActiveSql } from "./payoutAccount.service";
import { payoutView, type PayoutView } from "./payout.service";
import { MAX_ATTEMPTS } from "./stripeEvents.service";
import { getStripeGateway, isLiveMode, type BalanceSnapshot, type StripeMode } from "./stripeGateway.service";

/**
 * The System Admin's view of all card money: whose it is, whether Stripe
 * really holds it, and what needs somebody to look at.
 */

export interface AttentionItem {
  title: string;
  text: string;
  link: string;
  since: string;
}

export interface PaymentsOverview {
  mode: StripeMode | null;
  /** The platform's own balance at Stripe; null when Stripe does not answer. */
  stripe: { available: number; pending: number } | null;
  /** Money in that balance that belongs to others. */
  owed: { people: number; storage: number; refunds: number; total: number };
  /** What the platform may send to its own bank now without touching other people's money. */
  free: number | null;
  /** More than zero: Stripe holds less than MDTMS owes. What banks keep while they look into a dispute is not missing: it may come back. */
  missing: number;
  /** Money in people's own Stripe accounts. */
  with_people: { available: number; in_payout: number; returning: number };
  platform: { income: number; stripe_fees: number; refunds_paid: number; disputes_lost: number; disputes_open: number; result: number };
  attention: AttentionItem[];
  payments: { order_id: number; buyer: string; seller: string; paid: number; refunded: number; paid_at: string; released: number; waiting: number; on_hold: boolean }[];
  payouts: (PayoutView & { person: string })[];
}

const LIMIT = 20;
/** After this many refusals by Stripe something is stuck: the System Admin was told once, and it stays on the list. */
const STUCK = 3;
const PEOPLE = "/admin/payments?tab=people";
const SETUP = "/admin/payments?tab=setup";

/** Everything somebody has to look at, the most urgent kind first. */
async function attentionItems(livemode: boolean): Promise<AttentionItem[]> {
  const order = (id: unknown) => `/orders/${id}`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const find = async (sql: string, item: (r: any) => Omit<AttentionItem, "since">): Promise<AttentionItem[]> =>
    (await pool.query(`${sql} LIMIT ${LIMIT}`, [livemode])).rows.map((r) => ({ ...item(r), since: new Date(r.since).toISOString() }));
  const open = `EXISTS (SELECT 1 FROM earning_allocations a WHERE a.card_payment_id = p.id AND a.status IN ('waiting', 'ready', 'releasing'))`;

  const lists = await Promise.all([
    find(
      `SELECT d.order_id, d.amount_cents, d.reason, d.answer_by, d.created_at AS since FROM payment_disputes d WHERE d.livemode = $1 AND d.outcome IS NULL ORDER BY d.answer_by NULLS LAST`,
      (r) => ({
        title: `The buyer's bank disputes order #${r.order_id}`, link: order(r.order_id),
        text: `${cadText(Number(r.amount_cents))}: ${disputeReasonText(r.reason)}.${r.answer_by ? ` Answer on Stripe's website before ${dayText(new Date(r.answer_by))}.` : ""}`,
      })
    ),
    find(
      `SELECT p.order_id, o.cancelled_at AS since FROM card_payments p JOIN orders o ON o.id = p.order_id
       WHERE p.livemode = $1 AND p.status = 'paid' AND p.cancel_handled AND p.decided_at IS NULL AND o.tracking_status = 'CANCELLED' AND ${open} ORDER BY o.cancelled_at`,
      (r) => ({ title: `Order #${r.order_id} was cancelled on the way`, link: order(r.order_id), text: "Decide what the buyer gets back and who is still paid." })
    ),
    find(
      `SELECT h.order_id, h.reason, h.created_at AS since FROM order_holds h JOIN card_payments p ON p.order_id = h.order_id AND p.status = 'paid' AND p.livemode = $1
       WHERE h.lifted_at IS NULL AND ${open}
         AND NOT EXISTS (SELECT 1 FROM payment_disputes d WHERE d.order_id = h.order_id AND d.outcome IS NULL) ORDER BY h.created_at`,
      (r) => ({ title: `Money of order #${r.order_id} is on hold`, link: order(r.order_id), text: String(r.reason) })
    ),
    find(
      `SELECT r.order_id, r.amount_cents, r.status, r.error, r.created_at AS since FROM refunds r
       WHERE r.livemode = $1 AND ((r.status IN ('ready', 'sending') AND r.failures >= ${STUCK}) OR (r.status = 'failed' AND r.stripe_refund_id IS NOT NULL)) ORDER BY r.created_at`,
      (r) => ({
        title: `A refund for order #${r.order_id} ${r.status === "failed" ? "came back" : "is stuck"}`, link: order(r.order_id),
        text: r.status === "failed" ? `The buyer's bank did not take ${cadText(Number(r.amount_cents))}. Pay the buyer another way, then say so on the order's page.` : `${cadText(Number(r.amount_cents))}: ${r.error ?? "Stripe refuses it"}`,
      })
    ),
    find(
      `SELECT a.order_id, a.label, a.error, a.updated_at AS since FROM earning_allocations a WHERE a.livemode = $1 AND a.status IN ('ready', 'releasing') AND a.failures >= ${STUCK} ORDER BY a.updated_at`,
      (r) => ({ title: `Money of order #${r.order_id} cannot be released`, link: order(r.order_id), text: `${r.label}: ${r.error ?? "Stripe refuses it"}` })
    ),
    find(
      `SELECT d.order_id, d.amount_cents, d.error, d.created_at AS since FROM deductions d WHERE d.livemode = $1 AND d.status IN ('ready', 'sending') AND d.failures >= ${STUCK} ORDER BY d.created_at`,
      (r) => ({ title: `Order #${r.order_id}: money is not back yet`, link: order(r.order_id), text: `${cadText(Number(r.amount_cents))}: ${r.error ?? "Stripe refuses it"}` })
    ),
    find(
      `SELECT y.id, y.amount_cents, y.error, y.created_at AS since, u.full_name FROM payouts y JOIN users u ON u.id = y.user_id
       WHERE y.livemode = $1 AND y.status = 'sending' AND y.failures >= ${STUCK} ORDER BY y.created_at`,
      (r) => ({ title: `Payout #${r.id} needs a look`, link: "/admin/payments", text: `${r.full_name}, ${cadText(Number(r.amount_cents))}: ${r.error ?? "Stripe does not say what became of it"}` })
    ),
    find(
      `SELECT p.order_id, o.received_at AS since FROM card_payments p JOIN orders o ON o.id = p.order_id
       WHERE p.livemode = $1 AND p.status = 'paid' AND o.tracking_status = 'DELIVERED' AND o.received_at < NOW() - INTERVAL '1 day'
         AND EXISTS (SELECT 1 FROM earning_allocations a WHERE a.card_payment_id = p.id AND a.kind = 'storage' AND a.status = 'waiting') ORDER BY o.received_at`,
      (r) => ({
        title: `The storage of order #${r.order_id} is still open`, link: order(r.order_id),
        text: "The order was delivered, but the Pit-Stop has not marked the package as released. Until then nobody knows what the storage costs.",
      })
    ),
    find(
      `SELECT a.payee_user_id, u.full_name, SUM(a.amount_cents - a.unused_cents - a.refunded_cents) AS cents, MIN(a.eligible_at) AS since
       FROM earning_allocations a JOIN users u ON u.id = a.payee_user_id
       WHERE a.livemode = $1 AND a.status = 'ready' AND a.eligible_at < NOW() - INTERVAL '7 days' AND NOT ${payoutActiveSql("a.payee_user_id")}
       GROUP BY a.payee_user_id, u.full_name ORDER BY MIN(a.eligible_at)`,
      (r) => ({ title: `${r.full_name} cannot be paid`, link: PEOPLE, text: `${cadText(Number(r.cents))} waits because this person is not registered for payouts.` })
    ),
    find(
      `SELECT COUNT(*)::int AS n, MIN(received_at) AS since, MAX(error) AS error FROM stripe_events WHERE livemode = $1 AND status = 'failed' AND attempts >= ${MAX_ATTEMPTS} HAVING COUNT(*) > 0`,
      (r) => ({
        title: `${r.n} ${r.n === 1 ? "message" : "messages"} from Stripe could not be handled`, link: SETUP,
        text: `Tell the people who look after the MDTMS server: ${r.error ?? "no reason was saved"}`,
      })
    ),
  ]);
  return lists.flat();
}

export async function getPaymentsOverview(): Promise<PaymentsOverview> {
  const stripe = getStripeGateway();
  const livemode = isLiveMode();
  const [totals, balance, attention, payments, payouts] = await Promise.all([
    accountTotals(livemode),
    stripe
      ? stripe.getBalance(null).catch((err): BalanceSnapshot | null => {
          console.error("[payments] Stripe balance not read:", err instanceof Error ? err.message : err);
          return null;
        })
      : null,
    attentionItems(livemode),
    pool.query(
      `SELECT p.order_id, p.amount_cents, p.refunded_cents, p.paid_at, bu.full_name AS buyer, COALESCE(NULLIF(su.company_name, ''), su.full_name) AS seller,
              s.released, s.waiting, EXISTS (SELECT 1 FROM order_holds h WHERE h.order_id = p.order_id AND h.lifted_at IS NULL) AS on_hold
       FROM card_payments p JOIN orders o ON o.id = p.order_id JOIN users bu ON bu.id = o.receiver_user_id JOIN users su ON su.id = o.sender_user_id
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(a.amount_cents - a.unused_cents - a.refunded_cents) FILTER (WHERE a.status = 'released'), 0)::int AS released,
                COALESCE(SUM(a.amount_cents - a.unused_cents - a.refunded_cents) FILTER (WHERE a.status <> 'released'), 0)::int AS waiting
         FROM earning_allocations a WHERE a.card_payment_id = p.id) s ON TRUE
       WHERE p.livemode = $1 AND p.status = 'paid' ORDER BY p.paid_at DESC LIMIT ${LIMIT}`,
      [livemode]
    ),
    pool.query(
      `SELECT y.*, COALESCE(NULLIF(u.company_name, ''), u.full_name) AS person FROM payouts y JOIN users u ON u.id = y.user_id
       WHERE y.livemode = $1 ORDER BY y.id DESC LIMIT ${LIMIT}`,
      [livemode]
    ),
  ]);
  // What MDTMS owes or has earned is a minus in the record.
  const people = -totals.payee_pending;
  const storage = -totals.storage_held;
  const refunds = -totals.refunds_payable;
  const owed = people + storage + refunds;
  const income = -totals.platform_revenue;
  const result = income - totals.stripe_fees - totals.refund_losses - totals.dispute_losses;
  return {
    mode: stripe?.mode ?? null,
    stripe: balance ? { available: fromCents(balance.available_cents), pending: fromCents(balance.pending_cents) } : null,
    owed: { people: fromCents(people), storage: fromCents(storage), refunds: fromCents(refunds), total: fromCents(owed) },
    free: balance ? fromCents(Math.max(balance.available_cents - owed, 0)) : null,
    missing: balance ? fromCents(Math.max(owed - balance.available_cents - balance.pending_cents - totals.disputes_open, 0)) : 0,
    with_people: { available: fromCents(-totals.payee_available), in_payout: fromCents(-totals.payee_in_payout), returning: fromCents(-totals.payee_returning) },
    platform: {
      income: fromCents(income), stripe_fees: fromCents(totals.stripe_fees), refunds_paid: fromCents(totals.refund_losses),
      disputes_lost: fromCents(totals.dispute_losses), disputes_open: fromCents(totals.disputes_open), result: fromCents(result),
    },
    attention,
    payments: payments.rows.map((r) => ({
      order_id: Number(r.order_id), buyer: String(r.buyer), seller: String(r.seller), paid: fromCents(Number(r.amount_cents)), refunded: fromCents(Number(r.refunded_cents)),
      paid_at: new Date(r.paid_at).toISOString(), released: fromCents(Number(r.released)), waiting: fromCents(Number(r.waiting)), on_hold: Boolean(r.on_hold),
    })),
    payouts: payouts.rows.map((r) => ({ ...payoutView(r), person: String(r.person) })),
  };
}
