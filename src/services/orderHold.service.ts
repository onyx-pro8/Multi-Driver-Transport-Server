import type { PoolClient } from "pg";
import { pool } from "../database";
import { notifyUsers, orderLinkFor } from "./notification.service";
import { alertAdmins } from "./refund.service";

/**
 * Reasons to keep the money of an order where it is: the buyer reports a
 * problem, a Pit-Stop finds damage, the buyer's bank disputes the payment, or
 * the System Admin wants to look first. Only the System Admin lifts a hold.
 */

export type HoldKind = "buyer" | "pitstop" | "dispute" | "admin" | "leg";

export class HoldError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export interface OrderHold {
  id: number;
  /** One person's share; null when it stops the whole order. */
  allocation_id: number | null;
  kind: HoldKind;
  reason: string;
  created_by: string | null;
  created_at: string;
  lifted_at: string | null;
  lifted_by: string | null;
  lift_note: string | null;
}

type Db = Pick<PoolClient, "query">;

/** SQL that is true while a share (a row of earning_allocations with this alias) may not be released. */
export const onHoldSql = (share: string) =>
  `EXISTS (SELECT 1 FROM order_holds h WHERE h.order_id = ${share}.order_id AND h.lifted_at IS NULL
           AND (h.allocation_id IS NULL OR h.allocation_id = ${share}.id))`;

/** `reference` makes a hold unique, such as a dispute's number. Returns false when it was there already. */
export async function addHold(
  db: Db,
  input: { order_id: number; kind: HoldKind; reason: string; allocation_id?: number | null; reference?: string | null; created_by?: number | null }
): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO order_holds (order_id, allocation_id, kind, reason, reference, created_by) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (kind, reference) WHERE reference IS NOT NULL DO NOTHING RETURNING id`,
    [input.order_id, input.allocation_id ?? null, input.kind, input.reason.slice(0, 1000), input.reference ?? null, input.created_by ?? null]
  );
  return result.rows[0] != null;
}

export async function listHolds(orderId: number): Promise<OrderHold[]> {
  const result = await pool.query(
    `SELECT h.*, c.full_name AS by_name, l.full_name AS lifter_name
     FROM order_holds h LEFT JOIN users c ON c.id = h.created_by LEFT JOIN users l ON l.id = h.lifted_by
     WHERE h.order_id = $1 ORDER BY h.id DESC`,
    [orderId]
  );
  return result.rows.map((r) => ({
    id: Number(r.id),
    allocation_id: r.allocation_id == null ? null : Number(r.allocation_id),
    kind: r.kind as HoldKind,
    reason: String(r.reason),
    created_by: r.by_name ?? null,
    created_at: new Date(r.created_at).toISOString(),
    lifted_at: r.lifted_at ? new Date(r.lifted_at).toISOString() : null,
    lifted_by: r.lifter_name ?? null,
    lift_note: r.lift_note ?? null,
  }));
}

/** The people who still wait for money from this order. */
async function waitingPayees(orderId: number): Promise<number[]> {
  const result = await pool.query(
    `SELECT DISTINCT payee_user_id FROM earning_allocations WHERE order_id = $1 AND status IN ('waiting', 'ready')`,
    [orderId]
  );
  return result.rows.map((r) => Number(r.payee_user_id));
}

export async function tellPayees(orderId: number, title: string, body: string, except: number | null = null): Promise<void> {
  await notifyUsers({ user_ids: await waitingPayees(orderId), order_id: orderId, type: "payment", title, body, link: "/payouts", exclude_user_id: except });
}

// ---------------------------------------------------------------------------
// The buyer reports a problem
// ---------------------------------------------------------------------------

export const BUYER_PROBLEMS = {
  not_received: "I did not receive it",
  missing: "Something is missing",
  damaged: "Damaged or spoiled",
  wrong: "Not what I ordered",
  other: "Something else",
} as const;
export type BuyerProblem = keyof typeof BUYER_PROBLEMS;

/** How long after the delivery a buyer can report a problem. */
export const REPORT_DAYS = 14;

/** Whether the buyer can report a problem with an order paid by card now; the reason when not. */
export async function reportBlockedReason(orderId: number): Promise<string | null> {
  const result = await pool.query(
    `SELECT o.card_payment AND o.payment_status = 'paid' AS paid, o.tracking_status,
            (SELECT MAX(h.timestamp) FROM order_status_history h WHERE h.order_id = o.id AND h.status = 'DELIVERED')
              < NOW() - ($2 || ' days')::interval AS late,
            EXISTS (SELECT 1 FROM order_holds h WHERE h.order_id = o.id AND h.kind = 'buyer' AND h.lifted_at IS NULL) AS open,
            (SELECT COALESCE(d.outcome, 'open') FROM payment_disputes d WHERE d.order_id = o.id AND d.outcome IS DISTINCT FROM 'won' LIMIT 1) AS dispute
     FROM orders o WHERE o.id = $1`,
    [orderId, String(REPORT_DAYS)]
  );
  const row = result.rows[0];
  if (!row?.paid) return "Problems are reported here for orders paid by card.";
  if (row.dispute === "open") return "Your bank is looking into this payment. Its answer counts.";
  if (row.dispute === "lost") return "Your bank has given you this payment back.";
  if (row.tracking_status === "CANCELLED") return "This order is cancelled.";
  if (row.open) return "You have already reported a problem. The System Admin is looking into it.";
  if (row.tracking_status === "DELIVERED" && row.late) return `Problems can be reported until ${REPORT_DAYS} days after the delivery.`;
  return null;
}

export async function reportBuyerProblem(orderId: number, buyerId: number, problem: BuyerProblem, note: string): Promise<void> {
  const order = await pool.query(`SELECT sender_user_id, receiver_user_id FROM orders WHERE id = $1 AND deleted_at IS NULL`, [orderId]);
  if (!order.rows[0] || Number(order.rows[0].receiver_user_id) !== buyerId) throw new HoldError("Order not found", 404);
  const blocked = await reportBlockedReason(orderId);
  if (blocked) throw new HoldError(blocked, 409);
  const text = note.trim();
  if (text.length < 5) throw new HoldError("Say in a few words what is wrong", 422);
  const reason = `${BUYER_PROBLEMS[problem]}: ${text}`;
  await addHold(pool, { order_id: orderId, kind: "buyer", reason, created_by: buyerId });
  await alertAdmins(orderId, `The buyer reports a problem with order #${orderId}`, `${reason}. The money that is not released yet stays on hold until you decide.`);
  await notifyUsers({
    user_ids: [Number(order.rows[0].sender_user_id)], order_id: orderId, type: "payment", link: orderLinkFor("seller", orderId),
    title: `The buyer reports a problem with order #${orderId}`, body: `${reason}. The System Admin looks into it and may contact you.`,
  });
  await tellPayees(
    orderId, `Money of order #${orderId} is on hold`, "The buyer reported a problem. The System Admin looks into it and may contact you.",
    Number(order.rows[0].sender_user_id)
  );
}

/** The goods are damaged or too warm at a Pit-Stop: the money of an order paid by card waits. */
export async function holdForPitstop(orderId: number, reason: string, reportedBy: number): Promise<void> {
  const paid = await pool.query(
    `SELECT 1 FROM orders o WHERE o.id = $1 AND o.card_payment AND o.payment_status = 'paid'
       AND NOT EXISTS (SELECT 1 FROM order_holds h WHERE h.order_id = o.id AND h.kind = 'pitstop' AND h.lifted_at IS NULL)`,
    [orderId]
  );
  if (!paid.rowCount) return;
  await addHold(pool, { order_id: orderId, kind: "pitstop", reason, created_by: reportedBy });
  await alertAdmins(orderId, `Money of order #${orderId} is on hold`, `${reason}. Decide who is paid, then lift the hold on the order's page.`);
}

// ---------------------------------------------------------------------------
// The System Admin
// ---------------------------------------------------------------------------

export async function addAdminHold(orderId: number, adminId: number, reason: string): Promise<void> {
  const text = reason.trim();
  if (text.length < 5) throw new HoldError("Say why the money is held", 422);
  const waiting = await waitingPayees(orderId);
  if (waiting.length === 0) throw new HoldError("There is no money of this order left to hold", 409);
  await addHold(pool, { order_id: orderId, kind: "admin", reason: text, created_by: adminId });
  await tellPayees(orderId, `Money of order #${orderId} is on hold`, `The System Admin looks into this order: ${text}`);
}

export async function liftHold(holdId: number, adminId: number, note: string): Promise<{ order_id: number }> {
  const text = note.trim();
  if (text.length < 3) throw new HoldError("Say what you decided", 422);
  const result = await pool.query(
    `UPDATE order_holds h SET lifted_at = NOW(), lifted_by = $2, lift_note = $3
     FROM orders o WHERE o.id = h.order_id AND h.id = $1 AND h.lifted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM payment_disputes d WHERE h.kind = 'dispute' AND d.stripe_dispute_id = h.reference AND d.outcome IS NULL)
     RETURNING h.order_id, h.kind, o.receiver_user_id`,
    [holdId, adminId, text.slice(0, 1000)]
  );
  const row = result.rows[0];
  if (!row) {
    const open = await pool.query(`SELECT 1 FROM order_holds WHERE id = $1 AND lifted_at IS NULL`, [holdId]);
    throw new HoldError(open.rowCount ? "The buyer's bank has not answered yet. The money waits until then" : "This hold is already lifted", 409);
  }
  const orderId = Number(row.order_id);
  await tellLifted(orderId, row.kind === "buyer" ? Number(row.receiver_user_id) : null, text);
  return { order_id: orderId };
}

/** Tells the buyer that their report is closed, and the people paid by the order when nothing holds their money any more. */
export async function tellLifted(orderId: number, reporterId: number | null, note: string): Promise<void> {
  if (reporterId != null) {
    await notifyUsers({
      user_ids: [reporterId], order_id: orderId, type: "payment", link: orderLinkFor("buyer", orderId),
      title: `Your report about order #${orderId} is closed`, body: `The System Admin decided: ${note}`,
    });
  }
  const left = await pool.query(`SELECT 1 FROM order_holds WHERE order_id = $1 AND lifted_at IS NULL LIMIT 1`, [orderId]);
  if (!left.rowCount) await tellPayees(orderId, `Money of order #${orderId} is no longer on hold`, "It is released at its usual time.");
}
