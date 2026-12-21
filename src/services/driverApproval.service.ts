import type { PoolClient } from "pg";
import { pool } from "../database";
import type { DriverApprovalStatus } from "../models/user.model";
import { logAdminAction } from "./adminAudit.service";
import { listAdminUserIds, notifyUsers } from "./notification.service";

/**
 * Driver approval. The System Admin approves each new driver before sellers can
 * choose them for deliveries; until then the driver can sign in and set up their
 * zones. A driver takes work only with an 'approved' row in `driver_approvals`.
 * Drivers who joined before approval existed got that row when the table was made.
 */

export class DriverApprovalError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * SQL that is true when this person is an approved driver. `userRef` is a
 * column or a parameter such as `u.id` or `$1`, never text from a request.
 */
export function driverApprovedSql(userRef: string): string {
  return `EXISTS (SELECT 1 FROM driver_approvals dap WHERE dap.user_id = ${userRef} AND dap.status = 'approved')`;
}

/** SQL that is true when the account aliased `alias` is a driver the System Admin has not decided on yet. */
export function driverWaitingSql(alias: string): string {
  return `(EXISTS (SELECT 1 FROM user_roles dr WHERE dr.user_id = ${alias}.id AND dr.role = 'driver')
           AND NOT EXISTS (SELECT 1 FROM driver_approvals dw WHERE dw.user_id = ${alias}.id AND dw.status IN ('approved', 'rejected')))`;
}

/** Which of these people are not approved drivers. */
export async function unapprovedDrivers(userIds: number[]): Promise<Set<number>> {
  const ids = [...new Set(userIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return new Set();
  const result = await pool.query(
    `SELECT x.id FROM unnest($1::int[]) AS x(id) WHERE NOT ${driverApprovedSql("x.id")}`,
    [ids]
  );
  return new Set(result.rows.map((r) => Number(r.id)));
}

/** Where this driver stands; without a decision yet they wait. */
export async function driverApprovalStatus(userId: number): Promise<DriverApprovalStatus> {
  const result = await pool.query(`SELECT status FROM driver_approvals WHERE user_id = $1`, [userId]);
  const status = result.rows[0]?.status;
  return status === "approved" || status === "rejected" ? status : "pending";
}

export async function isDriverApproved(userId: number): Promise<boolean> {
  return (await driverApprovalStatus(userId)) === "approved";
}

/** Why this driver may not accept a delivery yet, or null when they may. */
export async function driverApprovalBlock(userId: number): Promise<string | null> {
  const status = await driverApprovalStatus(userId);
  if (status === "approved") return null;
  return status === "rejected"
    ? "The System Admin did not approve your driver account, so you cannot accept deliveries."
    : "Your driver account is waiting for System Admin approval. You can accept deliveries once it is approved.";
}

/**
 * An account that becomes a driver waits for the System Admin. An earlier
 * decision stays, so giving up the driver role and taking it again changes
 * nothing. True when the account starts waiting now.
 */
export async function requestDriverApproval(userId: number, db: Pick<PoolClient, "query"> = pool): Promise<boolean> {
  const inserted = await db.query(
    `INSERT INTO driver_approvals (user_id, status) VALUES ($1, 'pending') ON CONFLICT (user_id) DO NOTHING`,
    [userId]
  );
  return (inserted.rowCount ?? 0) > 0;
}

/** Tells every System Admin that a new driver is waiting. Never throws. */
export async function notifyAdminsOfNewDriver(userId: number): Promise<void> {
  try {
    const found = await pool.query(`SELECT full_name, company_name FROM users WHERE id = $1`, [userId]);
    const row = found.rows[0];
    if (!row) return;
    const company = String(row.company_name ?? "").trim();
    await notifyUsers({
      user_ids: await listAdminUserIds(),
      type: "general",
      title: "New driver to approve",
      body: `${row.full_name}${company ? ` (${company})` : ""} joined as a driver and is waiting for your approval.`,
      link: `/admin/users/${userId}`,
    });
  } catch (err) {
    console.error("[drivers] admin notification failed:", err);
  }
}

/** Active driver accounts the System Admin has not decided on yet. */
export async function countWaitingDrivers(): Promise<number> {
  const result = await pool.query(`SELECT COUNT(*)::int AS n FROM users u WHERE u.is_active AND ${driverWaitingSql("u")}`);
  return Number(result.rows[0]?.n ?? 0);
}

export type DriverReviewAction = "approve" | "reject";

const REVIEW: Record<DriverReviewAction, { from: DriverApprovalStatus[]; to: DriverApprovalStatus }> = {
  approve: { from: ["pending", "rejected"], to: "approved" },
  reject: { from: ["pending"], to: "rejected" },
};

/**
 * The System Admin approves a waiting (or earlier rejected) driver, or rejects a
 * waiting one with a reason the driver sees. Kept in the account's change log.
 * An approved driver who should stop is suspended instead.
 */
export async function reviewDriver(
  userId: number,
  adminId: number,
  action: DriverReviewAction,
  note?: string | null
): Promise<void> {
  const rule = REVIEW[action];
  const found = await pool.query(
    `SELECT u.full_name,
            EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role = 'driver') AS is_driver
     FROM users u WHERE u.id = $1`,
    [userId]
  );
  const user = found.rows[0];
  if (!user) throw new DriverApprovalError("Account not found", 404);
  if (!user.is_driver) throw new DriverApprovalError("This account is not a driver", 409);
  const why = (note ?? "").trim().slice(0, 500);
  if (action === "reject" && why.length < 3) throw new DriverApprovalError("Say why the driver is not approved", 400);

  await requestDriverApproval(userId);
  const updated = await pool.query(
    `UPDATE driver_approvals
     SET status = $2, note = $3, reviewed_by = $4, reviewed_at = NOW(), updated_at = NOW()
     WHERE user_id = $1 AND status = ANY($5::text[])`,
    [userId, rule.to, why || null, adminId, rule.from]
  );
  if ((updated.rowCount ?? 0) === 0) {
    const now = await driverApprovalStatus(userId);
    throw new DriverApprovalError(
      now === "rejected"
        ? "This driver was already not approved"
        : action === "approve"
          ? "This driver is already approved"
          : "This driver is already approved. Suspend the account if they should stop.",
      409
    );
  }

  const name = String(user.full_name);
  await logAdminAction({
    adminId,
    targetType: "user",
    targetId: userId,
    action: `driver.${action}`,
    summary: action === "approve" ? `Approved ${name} as a driver` : `Did not approve ${name} as a driver: ${why}`,
    details: why ? { note: why } : {},
  });
  try {
    await notifyUsers({
      user_ids: [userId],
      type: "general",
      title: action === "approve" ? "You are approved as a driver" : "Your driver account was not approved",
      body:
        action === "approve"
          ? `The System Admin approved your driver account. Sellers can now choose you for deliveries in your zones.${why ? ` Note: ${why}` : ""}`
          : `The System Admin did not approve your driver account: ${why}`,
      link: action === "approve" ? "/driver-zones" : "/dashboard",
    });
  } catch (err) {
    console.error("[drivers] driver notification failed:", err);
  }
}
