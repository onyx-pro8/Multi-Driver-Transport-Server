import type { PoolClient } from "pg";
import { pool } from "../database";
import { cadText, fromCents, toCents } from "../models/payments.model";
import { logAdminAction } from "./adminAudit.service";
import { disputeReasonText } from "./dispute.service";
import { inTransaction, orderTotal, payeeBalances, postLedger, type LedgerAccount, type LedgerLine } from "./ledger.service";
import { notifyUsers } from "./notification.service";
import { listHolds, tellLifted, type OrderHold } from "./orderHold.service";
import { activePayees } from "./payoutAccount.service";
import { addRefund, alertAdmins, countsSql, listRefunds, sendRefund, tellBuyer, updateOrderAfterRefund, type RefundView } from "./refund.service";
import { StripeCallError, getStripeGateway, isLiveMode, requireStripe, type StripeMode } from "./stripeGateway.service";

/**
 * The System Admin decides what happens to the money of an order when
 * something went wrong: what the buyer gets back, and whose share pays it.
 *
 *  - A share that is not released yet simply gets smaller.
 *  - A released share is taken back from the person's Stripe account, as far as
 *    the money is still there. The buyer does not wait for that: MDTMS pays
 *    first, and gets the money back when Stripe allows it.
 *  - What is already at somebody's bank is paid by MDTMS.
 *  - When the buyer already has the money back, because their bank decided for
 *    them, the shares can cover what MDTMS lost.
 */

type Db = Pick<PoolClient, "query">;
const ALERT_AFTER = 3;

export class MoneyDecisionError extends Error {
  status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

export interface ShareMoney {
  id: number;
  kind: "goods" | "transport" | "storage";
  label: string;
  /** `registered`: Stripe can send them money. Otherwise their share waits. */
  payee: { id: number; name: string; registered: boolean };
  /** What the buyer paid for it, and what of that they got back. */
  paid: number;
  given_back: number;
  /** What the person gets, or already got. */
  left: number;
  /** The most the admin can still take from this line. */
  most: number;
  /** "working": the job is not finished. "ready": earned, waits for its release time. */
  status: "working" | "ready" | "releasing" | "released" | "closed";
  release_at: string | null;
  released_at: string | null;
  /** Of a released share: still in the person's Stripe account. The rest is at their bank, so MDTMS would pay it. */
  can_take_back: number;
  /** What the form starts with. */
  suggested: number;
}

export interface TakenMoney {
  id: number;
  person: string | null;
  label: string;
  amount: number;
  /** Where it came from: a share that was not released, the person's Stripe account, or MDTMS itself. */
  source: "share" | "transfer" | "platform";
  status: "done" | "taking" | "given_up";
  /** Why Stripe has not given it back yet. */
  problem: string | null;
  reason: string;
  created_at: string;
}

export interface DisputeMoney {
  id: number;
  amount: number;
  reason: string;
  outcome: "won" | "lost" | null;
  answer_by: string | null;
  /** Stripe's number, to find it on Stripe's website. */
  reference: string;
  created_at: string;
}

export interface OrderMoney {
  mode: StripeMode;
  paid: number;
  paid_at: string | null;
  refunded: number;
  stripe_fee: number | null;
  /** What MDTMS still keeps of its own fee, and what it lost on this order. */
  platform: { fee: number; lost: number; suggested: number };
  shares: ShareMoney[];
  /** Where money goes that the admin takes now: back to the buyer, or to cover what MDTMS lost. */
  target: "buyer" | "loss";
  limit: number;
  /** Storage nobody used. The buyer gets it back with the decision, on top of what the admin takes. */
  unused: number;
  /** Why nothing can be decided now. */
  blocked: string | null;
  /** The money waits for a decision because of this. */
  waiting_for: "cancelled" | "dispute" | "hold" | null;
  taken: TakenMoney[];
  refunds: RefundView[];
  disputes: DisputeMoney[];
  holds: OrderHold[];
}

interface ShareRow {
  id: number;
  kind: ShareMoney["kind"];
  label: string;
  user_id: number;
  person: string;
  status: "waiting" | "ready" | "releasing" | "released" | "cancelled";
  amount: number;
  unused: number;
  /** What the person gets. */
  left: number;
  /** What the buyer can still get back for it. Smaller than `left` when MDTMS paid a part itself. */
  most: number;
  eligible_at: Date | null;
  released_at: Date | null;
}

interface Money {
  order_id: number;
  buyer_id: number;
  cancelled: boolean;
  payment: { id: number; livemode: boolean; amount_cents: number; refunded_cents: number; fee_cents: number | null; paid_at: Date | null; decided: boolean };
  dispute: "open" | "lost" | null;
  shares: ShareRow[];
  /** Storage nobody used, not given back yet. Only for a cancelled order: a delivered one returns it by itself. */
  unused: number;
  platform_fee: number;
  loss: { account: "refund_losses" | "dispute_losses"; cents: number };
  target: OrderMoney["target"];
  limit: number;
  blocked: string | null;
}

/** Everything a decision needs. `lock` keeps it as it is until the transaction ends. */
async function loadMoney(db: Db, orderId: number, lock: boolean): Promise<Money | null> {
  const forUpdate = lock ? "FOR UPDATE" : "";
  const order = (await db.query(`SELECT id, receiver_user_id, tracking_status FROM orders WHERE id = $1 ${forUpdate}`, [orderId])).rows[0];
  const payment = (await db.query(`SELECT * FROM card_payments WHERE order_id = $1 AND status = 'paid' AND livemode = $2 ${forUpdate}`, [orderId, isLiveMode()]))
    .rows[0];
  if (!order || !payment) return null;
  const rows = await db.query(
    `SELECT a.*, COALESCE(NULLIF(u.company_name, ''), u.full_name) AS person,
            (SELECT COALESCE(SUM(d.amount_cents), 0) FROM deductions d
             WHERE d.allocation_id = a.id AND (d.source = 'platform' OR d.status = 'given_up'))::int AS platform_paid
     FROM earning_allocations a JOIN users u ON u.id = a.payee_user_id
     WHERE a.card_payment_id = $1 ORDER BY a.id ${lock ? "FOR UPDATE OF a" : ""}`,
    [payment.id]
  );
  const shares: ShareRow[] = rows.rows.map((r) => {
    const left = Number(r.amount_cents) - Number(r.unused_cents) - Number(r.refunded_cents);
    return {
      id: Number(r.id), kind: r.kind, label: String(r.label), user_id: Number(r.payee_user_id), person: String(r.person), status: r.status,
      amount: Number(r.amount_cents), unused: Number(r.unused_cents), left, most: Math.max(left - Number(r.platform_paid), 0),
      eligible_at: r.eligible_at ? new Date(r.eligible_at) : null, released_at: r.released_at ? new Date(r.released_at) : null,
    };
  });
  const facts = (
    await db.query(
      `SELECT (SELECT COALESCE(SUM(amount_cents), 0) FROM refunds r WHERE r.card_payment_id = $1 AND ${countsSql("r")})::int AS going_back,
              EXISTS (SELECT 1 FROM refunds WHERE card_payment_id = $1 AND kind = 'storage') AS storage_back,
              (SELECT COALESCE(outcome, 'open') FROM payment_disputes WHERE card_payment_id = $1 AND outcome IS DISTINCT FROM 'won' LIMIT 1) AS dispute`,
      [payment.id]
    )
  ).rows[0];
  const base = { order_id: orderId, livemode: Boolean(payment.livemode) };
  const dispute = (facts.dispute as Money["dispute"]) ?? null;
  const toRefund = Math.max(Number(payment.amount_cents) - Number(facts.going_back), 0);
  // Nothing is left to give back, but the buyer may have got more than the shares paid: then they can still cover it.
  const target = dispute === "lost" || toRefund === 0 ? "loss" : "buyer";
  const account = dispute === "lost" ? "dispute_losses" : "refund_losses";
  const coming = await db.query(
    `SELECT COALESCE(SUM(amount_cents), 0)::int AS cents FROM deductions WHERE order_id = $1 AND livemode = $2 AND covers = $3 AND status IN ('ready', 'sending')`,
    [orderId, base.livemode, account]
  );
  const loss = Math.max((await orderTotal(db, base, account)) - Number(coming.rows[0].cents), 0);
  const cancelled = order.tracking_status === "CANCELLED";
  const decided = payment.decided_at != null;
  return {
    order_id: orderId,
    buyer_id: Number(order.receiver_user_id),
    cancelled,
    payment: {
      id: Number(payment.id), livemode: base.livemode, amount_cents: Number(payment.amount_cents), refunded_cents: Number(payment.refunded_cents),
      fee_cents: payment.fee_cents == null ? null : Number(payment.fee_cents), paid_at: payment.paid_at ? new Date(payment.paid_at) : null, decided,
    },
    dispute,
    shares,
    unused: cancelled && !decided && !facts.storage_back ? shares.reduce((sum, s) => sum + s.unused, 0) : 0,
    platform_fee: -(await orderTotal(db, base, "platform_revenue")),
    loss: { account, cents: loss },
    target,
    limit: target === "loss" ? loss : toRefund,
    blocked:
      dispute === "open" ? "The buyer's bank is looking into this payment. You can decide when the bank has answered."
      : cancelled && !payment.cancel_handled ? "The cancelled order is being refunded. Look again in a minute."
      : null,
  };
}

const availableOf = async (db: Db, userId: number, livemode: boolean) => Math.max((await payeeBalances(db, userId, livemode)).available_cents, 0);

/** What the admin sees about the money of one order paid by card, or null when there is none. */
export async function getOrderMoney(orderId: number): Promise<OrderMoney | null> {
  const money = await loadMoney(pool, orderId, false);
  if (!money) return null;
  const { payment } = money;
  const [taken, refunds, disputes, holds, registered] = await Promise.all([
    pool.query(
      `SELECT d.*, a.label, COALESCE(NULLIF(u.company_name, ''), u.full_name) AS person
       FROM deductions d LEFT JOIN earning_allocations a ON a.id = d.allocation_id LEFT JOIN users u ON u.id = a.payee_user_id
       WHERE d.order_id = $1 AND d.livemode = $2 ORDER BY d.id`,
      [orderId, payment.livemode]
    ),
    listRefunds(orderId),
    pool.query(`SELECT * FROM payment_disputes WHERE card_payment_id = $1 ORDER BY id`, [payment.id]),
    listHolds(orderId),
    activePayees(money.shares.map((s) => s.user_id)),
  ]);
  const undecided = money.cancelled && !payment.decided && money.target === "buyer";
  // Two shares of one person can only be taken back from the same money once.
  const balances = new Map<number, number>();
  const shares: ShareMoney[] = [];
  for (const s of money.shares) {
    let back = 0;
    if (s.status === "released" && s.most > 0) {
      const available = balances.get(s.user_id) ?? (await availableOf(pool, s.user_id, payment.livemode));
      back = Math.min(s.most, available);
      balances.set(s.user_id, available - back);
    }
    shares.push({
      id: s.id, kind: s.kind, label: s.label, payee: { id: s.user_id, name: s.person, registered: registered.has(s.user_id) },
      paid: fromCents(s.amount), given_back: fromCents(s.amount - s.most), left: fromCents(s.left), most: fromCents(s.most),
      status: s.status === "waiting" ? "working" : s.status === "cancelled" ? "closed" : s.status,
      release_at: s.status === "ready" && s.eligible_at ? s.eligible_at.toISOString() : null,
      released_at: s.released_at ? s.released_at.toISOString() : null,
      can_take_back: fromCents(back),
      // After a cancel: what was not earned goes back to the buyer.
      suggested: undecided && s.status === "waiting" ? fromCents(s.most) : 0,
    });
  }
  const open = money.shares.some((s) => ["waiting", "ready", "releasing"].includes(s.status));
  const held = holds.some((h) => !h.lifted_at);
  return {
    mode: payment.livemode ? "live" : "test",
    paid: fromCents(payment.amount_cents),
    paid_at: payment.paid_at ? payment.paid_at.toISOString() : null,
    refunded: fromCents(payment.refunded_cents),
    stripe_fee: payment.fee_cents == null ? null : fromCents(payment.fee_cents),
    platform: { fee: fromCents(money.platform_fee), lost: fromCents(money.loss.cents), suggested: undecided ? fromCents(money.platform_fee) : 0 },
    shares,
    target: money.target,
    limit: fromCents(money.limit),
    unused: fromCents(money.target === "buyer" ? money.unused : 0),
    blocked: money.blocked,
    waiting_for: !open ? null : money.cancelled && !payment.decided ? "cancelled" : !held ? null : money.dispute === "lost" ? "dispute" : "hold",
    taken: taken.rows.map((r) => ({
      id: Number(r.id), person: r.person ?? null, label: r.allocation_id == null ? "MDTMS's fee" : String(r.label), amount: fromCents(Number(r.amount_cents)),
      source: r.source as TakenMoney["source"], status: r.status === "done" ? "done" : r.status === "given_up" ? "given_up" : "taking",
      problem: r.status === "ready" && r.error ? String(r.error) : null, reason: String(r.reason), created_at: new Date(r.created_at).toISOString(),
    })),
    refunds,
    disputes: disputes.rows.map((r) => ({
      id: Number(r.id), amount: fromCents(Number(r.amount_cents)), reason: disputeReasonText(r.reason), outcome: r.outcome ?? null,
      answer_by: r.answer_by ? new Date(r.answer_by).toISOString() : null, reference: String(r.stripe_dispute_id), created_at: new Date(r.created_at).toISOString(),
    })),
    holds,
  };
}

// ---------------------------------------------------------------------------
// Deciding
// ---------------------------------------------------------------------------

export interface MoneyDecision {
  /** What is taken from each share; `share_id` null is MDTMS's own fee. */
  lines: { share_id: number | null; amount: number }[];
  /** The buyer and everybody paid by this order can read it. */
  reason: string;
  /** Lift the holds, so that what is left is released. Deciding about a cancelled order always does that. */
  release_rest: boolean;
}

interface Step {
  share: ShareRow | null;
  source: TakenMoney["source"];
  cents: number;
  /** The account the money comes from. */
  from: LedgerAccount;
}

const ledgerLine = (account: LedgerAccount, userId: number | undefined, amount_cents: number): LedgerLine =>
  account.startsWith("payee_") ? { account, user_id: userId, amount_cents } : { account, amount_cents };

export async function decideMoney(orderId: number, adminId: number, decision: MoneyDecision): Promise<void> {
  requireStripe();
  const reason = decision.reason.trim();
  if (reason.length < 5) throw new MoneyDecisionError("Say in a few words why. The buyer and the people paid by this order read it.", 422);

  const done = await inTransaction(async (client) => {
    const money = await loadMoney(client, orderId, true);
    if (!money) throw new MoneyDecisionError("This order was not paid by card", 404);
    if (money.blocked) throw new MoneyDecisionError(money.blocked);
    const { payment, target, loss } = money;
    const base = { livemode: payment.livemode, order_id: orderId, note: reason };
    const steps = await planSteps(client, money, decision.lines);
    const total = steps.reduce((sum, s) => sum + s.cents, 0);
    const first = money.cancelled && !payment.decided;
    const lift = decision.release_rest || first;
    const holds = await client.query(`SELECT kind FROM order_holds WHERE order_id = $1 AND lifted_at IS NULL`, [orderId]);
    if (total === 0 && !first && !(lift && holds.rows.length > 0)) throw new MoneyDecisionError("Type at least one amount", 422);
    if (total > money.limit) {
      throw new MoneyDecisionError(
        target === "loss" ? `MDTMS lost ${cadText(money.limit)} on this order, so no more than that can be taken` : `The buyer can get ${cadText(money.limit)} back at most`,
        422
      );
    }

    const back = target === "buyer" ? total + money.unused : 0;
    let refundId: number | null = null;
    if (back > 0) {
      refundId = await addRefund(client, { card_payment_id: payment.id, kind: "decision", amount_cents: back, reason, created_by: adminId });
      await postLedger(client, {
        ...base, reference: `refund:${refundId}`, kind: "refund",
        lines: [
          ...steps.map((s) => ledgerLine(s.source === "transfer" ? "refund_losses" : s.from, s.share?.user_id, s.cents)),
          { account: "storage_held", amount_cents: money.unused },
          { account: "refunds_payable", amount_cents: -back },
        ],
      });
    } else if (money.unused > 0) {
      await postLedger(client, {
        ...base, reference: `storage-covers:${payment.id}`, kind: "deduction",
        lines: [{ account: "storage_held", amount_cents: money.unused }, { account: loss.account, amount_cents: -money.unused }],
      });
    }

    const toTake: number[] = [];
    for (const s of steps) {
      const covers = target === "loss" ? loss.account : s.source === "transfer" ? "refund_losses" : "refund";
      const saved = await client.query(
        `INSERT INTO deductions (order_id, livemode, refund_id, allocation_id, source, covers, amount_cents, reason, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [orderId, payment.livemode, refundId, s.share?.id ?? null, s.source, covers, s.cents, reason.slice(0, 1000), s.source === "transfer" ? "ready" : "done", adminId]
      );
      const id = Number(saved.rows[0].id);
      if (s.source === "transfer") {
        // The person cannot withdraw it any more, even while Stripe has not given it back yet.
        await postLedger(client, {
          ...base, reference: `deduction:${id}`, kind: "deduction",
          lines: [ledgerLine("payee_available", s.share!.user_id, s.cents), ledgerLine("payee_returning", s.share!.user_id, -s.cents)],
        });
        toTake.push(id);
      } else if (target === "loss") {
        await postLedger(client, {
          ...base, reference: `deduction:${id}`, kind: "deduction",
          lines: [ledgerLine(s.from, s.share?.user_id, s.cents), { account: loss.account, amount_cents: -s.cents }],
        });
      }
      // What MDTMS pays itself does not make the person's share smaller.
      if (s.share && s.source !== "platform") {
        s.share.left -= s.cents;
        await client.query(
          `UPDATE earning_allocations SET refunded_cents = refunded_cents + $2, updated_at = NOW(),
                  status = CASE WHEN status IN ('waiting', 'ready') AND amount_cents - unused_cents - refunded_cents - $2 = 0 THEN 'cancelled' ELSE status END
           WHERE id = $1`,
          [s.share.id, s.cents]
        );
      }
    }

    if (first) await releaseTheRest(client, money, base);
    if (lift) {
      await client.query(`UPDATE order_holds SET lifted_at = NOW(), lifted_by = $2, lift_note = $3 WHERE order_id = $1 AND lifted_at IS NULL`, [
        orderId, adminId, reason.slice(0, 1000),
      ]);
    }
    const what =
      target === "loss" ? `${cadText(total)} taken from shares to cover what MDTMS lost`
      : back > 0 ? `${cadText(back)} back to the buyer`
      : "nothing back to the buyer";
    await logAdminAction(
      {
        adminId, targetType: "order", targetId: orderId, action: "money.decision", summary: `Order #${orderId}: ${what}. ${reason}`,
        details: { lines: steps.map((s) => ({ share_id: s.share?.id ?? null, label: s.share?.label ?? "platform fee", source: s.source, cents: s.cents })), release_rest: lift },
      },
      client
    );
    const lifted = lift && holds.rows.length > 0;
    return { refundId, toTake, steps, lifted, reporter: lifted && holds.rows.some((h) => h.kind === "buyer") ? money.buyer_id : null };
  });

  if (done.refundId != null) {
    await sendRefund(done.refundId).catch((err) => console.error(`[refunds] refund ${done.refundId} not sent yet:`, err instanceof Error ? err.message : err));
  }
  for (const id of done.toTake) {
    await takeBack(id).catch((err) => console.error(`[payments] deduction ${id} not taken back yet:`, err instanceof Error ? err.message : err));
  }
  await tellAboutDeductions(orderId, done.steps, reason);
  if (done.lifted) await tellLifted(orderId, done.reporter, reason);
}

/** Splits what the admin typed into where each amount really comes from. */
async function planSteps(client: Db, money: Money, lines: MoneyDecision["lines"]): Promise<Step[]> {
  const { livemode } = money.payment;
  const asked = new Set(lines.filter((l) => l.amount > 0).map((l) => l.share_id));
  const owners = money.shares.filter((s) => s.status === "released" && asked.has(s.id)).map((s) => s.user_id);
  const available = new Map<number, number>();
  for (const id of [...new Set(owners)].sort((a, b) => a - b)) {
    // Nobody starts a payout of this money at the same moment.
    await client.query(`SELECT 1 FROM payout_accounts WHERE user_id = $1 AND livemode = $2 FOR UPDATE`, [id, livemode]);
    available.set(id, await availableOf(client, id, livemode));
  }
  const steps: Step[] = [];
  const seen = new Set<number | null>();
  for (const line of lines) {
    const cents = toCents(line.amount);
    if (cents === 0) continue;
    if (cents < 0 || seen.has(line.share_id)) throw new MoneyDecisionError("Check the amounts", 422);
    seen.add(line.share_id);
    if (line.share_id == null) {
      if (money.target === "loss") throw new MoneyDecisionError("MDTMS's own fee cannot cover its own loss", 422);
      if (cents > money.platform_fee) throw new MoneyDecisionError(`MDTMS keeps ${cadText(money.platform_fee)} of this order, so its fee cannot give back more`, 422);
      steps.push({ share: null, source: "platform", cents, from: "platform_revenue" });
      continue;
    }
    const share = money.shares.find((s) => s.id === line.share_id);
    if (!share) throw new MoneyDecisionError("This share does not belong to the order", 404);
    if (share.status === "releasing") throw new MoneyDecisionError(`${share.label}: this money is being released right now. Try again in ten minutes.`);
    if (cents > share.most) throw new MoneyDecisionError(`${share.label}: only ${cadText(share.most)} is left`, 422);
    if (share.status !== "released") {
      steps.push({ share, source: "share", cents, from: share.kind === "storage" && share.status === "waiting" ? "storage_held" : "payee_pending" });
      continue;
    }
    const back = Math.min(cents, available.get(share.user_id)!);
    available.set(share.user_id, available.get(share.user_id)! - back);
    if (back > 0) steps.push({ share, source: "transfer", cents: back, from: "payee_available" });
    if (cents > back) {
      if (money.target === "loss") throw new MoneyDecisionError(`${share.person} has already withdrawn this money, so it cannot be taken back`, 422);
      steps.push({ share, source: "platform", cents: cents - back, from: "refund_losses" });
    }
  }
  return steps;
}

/** A cancelled order is decided: what is left of each share goes to its owner now. */
async function releaseTheRest(client: Db, money: Money, base: { livemode: boolean; order_id: number; note: string }): Promise<void> {
  for (const s of money.shares) {
    if (s.kind === "storage" && s.status === "waiting" && s.left > 0) {
      await postLedger(client, {
        ...base, reference: `storage-used:${s.id}`, kind: "storage_used",
        lines: [{ account: "storage_held", amount_cents: s.left }, { account: "payee_pending", user_id: s.user_id, amount_cents: -s.left }],
      });
    }
  }
  await client.query(
    `UPDATE earning_allocations SET status = 'ready', milestone_at = COALESCE(milestone_at, NOW()), eligible_at = NOW(), updated_at = NOW()
     WHERE card_payment_id = $1 AND status IN ('waiting', 'ready')`,
    [money.payment.id]
  );
  await client.query(`UPDATE card_payments SET decided_at = NOW(), updated_at = NOW() WHERE id = $1`, [money.payment.id]);
}

async function tellAboutDeductions(orderId: number, steps: Step[], reason: string): Promise<void> {
  const people = new Map<number, { cents: number; released: boolean }>();
  for (const s of steps) {
    if (!s.share || s.source === "platform") continue;
    const sum = people.get(s.share.user_id) ?? { cents: 0, released: false };
    people.set(s.share.user_id, { cents: sum.cents + s.cents, released: sum.released || s.source === "transfer" });
  }
  for (const [userId, { cents, released }] of people) {
    const why = /[.!?]$/.test(reason) ? reason : `${reason}.`;
    await notifyUsers({
      user_ids: [userId], order_id: orderId, type: "payment", link: "/payouts",
      title: `You get ${cadText(cents)} less for order #${orderId}`,
      body: `The System Admin decided: ${why}${released ? " It comes out of the money you can withdraw." : ""} Contact the System Admin if you do not agree.`,
    });
  }
}

// ---------------------------------------------------------------------------
// Taking released money back
// ---------------------------------------------------------------------------

/** Asks Stripe for one amount back from a person's account. Returns false when there is nothing to do now. */
export async function takeBack(id: number): Promise<boolean> {
  const stripe = requireStripe();
  // "sending" for more than ten minutes: the server stopped, or Stripe's answer got lost.
  const claimed = await pool.query(
    `WITH due AS (
       SELECT id, status AS was FROM deductions WHERE id = $1 AND livemode = $2 AND status IN ('ready', 'sending') AND try_at <= NOW() FOR UPDATE
     )
     UPDATE deductions d SET status = 'sending', try_at = NOW() + INTERVAL '10 minutes', updated_at = NOW()
     FROM due, earning_allocations a WHERE d.id = due.id AND a.id = d.allocation_id RETURNING d.*, due.was, a.transfer_id`,
    [id, isLiveMode()]
  );
  const row = claimed.rows[0];
  if (!row) return false;
  const amount = Number(row.amount_cents);
  const which = { transfer_id: String(row.transfer_id), deduction_id: id };
  let attempt = Number(row.attempt);
  try {
    let reversal: { id: string } | null = null;
    if (row.was === "sending") {
      reversal = await stripe.findReversal(which);
      // It never arrived. A new key, because the old one may repeat the lost answer.
      if (!reversal) {
        attempt += 1;
        await pool.query(`UPDATE deductions SET attempt = $2 WHERE id = $1`, [id, attempt]);
      }
    }
    reversal ??= await stripe.reverseTransfer({ ...which, amount_cents: amount, key: `mdtms-reversal-${id}-${attempt}` });
    await recordTaken(id, reversal.id);
    return true;
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    if (err instanceof StripeCallError && err.outcome === "refused") {
      const earlier = await stripe.findReversal(which).catch(() => undefined);
      if (earlier) {
        await recordTaken(id, earlier.id);
        return true;
      }
      if (earlier === null) {
        // Usually the person's money has not settled at Stripe yet; some hours later it works.
        const failed = await pool.query(
          `UPDATE deductions SET status = 'ready', attempt = attempt + 1, failures = failures + 1, error = $2,
                  try_at = NOW() + (LEAST(failures + 1, 24) || ' hours')::interval, updated_at = NOW()
           WHERE id = $1 RETURNING failures`,
          [id, message]
        );
        if (Number(failed.rows[0]?.failures) === ALERT_AFTER) {
          await alertAdmins(
            Number(row.order_id),
            `Order #${row.order_id}: ${cadText(amount)} is not back yet`,
            `Stripe does not give it back yet: ${message}. MDTMS keeps trying. On the order's page you can also let the person keep it.`
          );
        }
        throw err;
      }
    }
    await pool.query(`UPDATE deductions SET error = $2, updated_at = NOW() WHERE id = $1`, [id, message]);
    throw err;
  }
}

async function recordTaken(id: number, reversalId: string): Promise<void> {
  await inTransaction(async (client) => {
    const saved = await client.query(
      `UPDATE deductions d SET status = 'done', reversal_id = $2, error = NULL, updated_at = NOW()
       FROM earning_allocations a WHERE d.id = $1 AND a.id = d.allocation_id AND d.status = 'sending' RETURNING d.*, a.payee_user_id`,
      [id, reversalId]
    );
    const row = saved.rows[0];
    if (!row) return;
    const cents = Number(row.amount_cents);
    await client.query(`UPDATE earning_allocations SET reversed_cents = reversed_cents + $2, updated_at = NOW() WHERE id = $1`, [row.allocation_id, cents]);
    await postLedger(client, {
      reference: `deduction-taken:${id}`, kind: "deduction_taken", livemode: Boolean(row.livemode), order_id: Number(row.order_id),
      lines: [
        { account: "payee_returning", user_id: Number(row.payee_user_id), amount_cents: cents },
        { account: row.covers as LedgerAccount, amount_cents: -cents },
        { account: "stripe_balance", amount_cents: cents },
        { account: "connected_balance", amount_cents: -cents },
      ],
    });
  });
}

/** The admin stops waiting for Stripe: the person keeps the money and MDTMS pays it. */
export async function letThemKeep(id: number, adminId: number): Promise<{ order_id: number }> {
  const kept = await inTransaction(async (client) => {
    const saved = await client.query(
      `UPDATE deductions d SET status = 'given_up', updated_at = NOW()
       FROM earning_allocations a WHERE d.id = $1 AND a.id = d.allocation_id AND d.source = 'transfer' AND d.status = 'ready' RETURNING d.*, a.payee_user_id`,
      [id]
    );
    const row = saved.rows[0];
    if (!row) throw new MoneyDecisionError("This money is being taken back right now, or that is finished already");
    const userId = Number(row.payee_user_id);
    const cents = Number(row.amount_cents);
    await client.query(`UPDATE earning_allocations SET refunded_cents = refunded_cents - $2, updated_at = NOW() WHERE id = $1`, [row.allocation_id, cents]);
    await postLedger(client, {
      reference: `deduction-given-up:${id}`, kind: "deduction_given_up", livemode: Boolean(row.livemode), order_id: Number(row.order_id),
      lines: [{ account: "payee_returning", user_id: userId, amount_cents: cents }, { account: "payee_available", user_id: userId, amount_cents: -cents }],
    });
    await logAdminAction(
      {
        adminId, targetType: "order", targetId: Number(row.order_id), action: "money.keep",
        summary: `Order #${row.order_id}: ${cadText(cents)} stays with the person, and MDTMS pays it`,
      },
      client
    );
    return { order_id: Number(row.order_id), userId, cents };
  });
  await notifyUsers({
    user_ids: [kept.userId], order_id: kept.order_id, type: "payment", link: "/payouts",
    title: `You keep ${cadText(kept.cents)} for order #${kept.order_id}`, body: "The System Admin no longer takes it back. You can withdraw it.",
  });
  return { order_id: kept.order_id };
}

/** The buyer's bank did not take a refund, and the System Admin has paid the buyer another way. */
export async function paidOtherwise(refundId: number, adminId: number, how: string): Promise<{ order_id: number }> {
  const paid = await inTransaction(async (client) => {
    await client.query(`SELECT o.id FROM orders o JOIN refunds r ON r.order_id = o.id WHERE r.id = $1 FOR UPDATE OF o`, [refundId]);
    const saved = await client.query(
      `UPDATE refunds SET status = 'done', paid_otherwise = $2, done_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND livemode = $3 AND status = 'failed' AND stripe_refund_id IS NOT NULL RETURNING *`,
      [refundId, how.trim().slice(0, 500), isLiveMode()]
    );
    const row = saved.rows[0];
    if (!row) throw new MoneyDecisionError("This refund does not wait for another way to pay");
    const orderId = Number(row.order_id);
    const cents = Number(row.amount_cents);
    await postLedger(client, {
      reference: `refund-outside:${refundId}`, kind: "refund_outside", livemode: Boolean(row.livemode), order_id: orderId, note: how,
      lines: [{ account: "refunds_payable", amount_cents: cents }, { account: "paid_outside", amount_cents: -cents }],
    });
    await updateOrderAfterRefund(client, Number(row.card_payment_id));
    await logAdminAction(
      { adminId, targetType: "order", targetId: orderId, action: "money.paid_otherwise", summary: `Order #${orderId}: ${cadText(cents)} paid to the buyer another way. ${how}` },
      client
    );
    return { order_id: orderId, cents };
  });
  await tellBuyer(paid.order_id, `${cadText(paid.cents)} was paid to you another way`, `Order #${paid.order_id}: ${how}`);
  return { order_id: paid.order_id };
}

/** Money that Stripe did not give back at once. */
export async function sweepDeductions(limit = 10): Promise<void> {
  if (!getStripeGateway()) return;
  const due = await pool.query(
    `SELECT id FROM deductions WHERE livemode = $1 AND status IN ('ready', 'sending') AND try_at <= NOW() ORDER BY try_at LIMIT $2`,
    [isLiveMode(), limit]
  );
  for (const row of due.rows) {
    await takeBack(Number(row.id)).catch((err) => console.error(`[payments] deduction ${row.id} not taken back:`, err instanceof Error ? err.message : err));
  }
}
