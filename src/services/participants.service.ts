import { pool } from "../database";
import {
  PUBLIC_USER_ROLES,
  isPublicUserRole,
  type PublicUserRole,
  type UserRole,
} from "../models/userRole.model";
import { notifyAdminsOfNewDriver, requestDriverApproval } from "./driverApproval.service";

export class ParticipantError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * SQL test that the user aliased as `alias` holds `role`. Use this instead of
 * `users.role = ...` when checking someone else's role: `users.role` is only
 * the role that account is using right now.
 */
export function hasRoleSql(alias: string, role: UserRole): string {
  return `EXISTS (SELECT 1 FROM user_roles ur_${role} WHERE ur_${role}.user_id = ${alias}.id AND ur_${role}.role = '${role}')`;
}

export async function userHasRole(userId: number, role: UserRole): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM user_roles WHERE user_id = $1 AND role = $2`,
    [userId, role]
  );
  return (result.rowCount ?? 0) > 0;
}

export async function listUserRoles(userId: number): Promise<UserRole[]> {
  const result = await pool.query(
    `SELECT role FROM user_roles WHERE user_id = $1 ORDER BY role`,
    [userId]
  );
  return result.rows.map((row) => String(row.role) as UserRole);
}

export interface ParticipantProfileInput {
  company_name?: string;
  phone?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
}

/**
 * Save the participant roles an account picked (Draft step 2) and the role it
 * starts in. Admin is never granted here. At least one role is required.
 */
export async function setParticipantRoles(
  userId: number,
  roles: PublicUserRole[],
  activeRole: PublicUserRole | undefined,
  profile: ParticipantProfileInput = {}
): Promise<void> {
  const unique = Array.from(new Set(roles.filter(isPublicUserRole)));
  if (unique.length === 0) {
    throw new ParticipantError("Choose at least one participant type", 400);
  }
  const active = activeRole && unique.includes(activeRole) ? activeRole : unique[0];

  let newDriver = false;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const current = await client.query(`SELECT role FROM users WHERE id = $1 FOR UPDATE`, [userId]);
    if (current.rowCount === 0) throw new ParticipantError("Account not found", 404);
    const isAdmin = String(current.rows[0].role) === "admin";

    await client.query(
      `DELETE FROM user_roles WHERE user_id = $1 AND role = ANY($2::text[]) AND NOT (role = ANY($3::text[]))`,
      [userId, [...PUBLIC_USER_ROLES], unique]
    );
    for (const role of unique) {
      await client.query(
        `INSERT INTO user_roles (user_id, role) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [userId, role]
      );
      // A new driver waits for the System Admin before sellers can choose them.
      if (role === "driver" && (await requestDriverApproval(userId, client))) newDriver = true;
    }

    const sets: string[] = ["roles_chosen = TRUE", "updated_at = NOW()"];
    const params: unknown[] = [userId];
    if (!isAdmin) {
      params.push(active);
      sets.push(`role = $${params.length}`);
    }
    if (typeof profile.company_name === "string") {
      params.push(profile.company_name.trim());
      sets.push(`company_name = $${params.length}`);
    }
    if (typeof profile.phone === "string" && profile.phone.trim()) {
      params.push(profile.phone.trim());
      sets.push(`phone = $${params.length}`);
    }
    if (typeof profile.address === "string" && profile.address.trim()) {
      params.push(profile.address.trim());
      sets.push(`address = $${params.length}`);
    }
    if (typeof profile.lat === "number" && typeof profile.lng === "number") {
      params.push(profile.lat, profile.lng);
      sets.push(`lat = $${params.length - 1}`, `lng = $${params.length}`);
    }
    await client.query(`UPDATE users SET ${sets.join(", ")} WHERE id = $1`, params);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  if (newDriver) await notifyAdminsOfNewDriver(userId);
}

/** Switch the role the account is using. The account must hold that role. */
export async function switchActiveRole(userId: number, role: UserRole): Promise<void> {
  if (!(await userHasRole(userId, role))) {
    throw new ParticipantError("You have not joined as this participant type", 403);
  }
  await pool.query(`UPDATE users SET role = $2, updated_at = NOW() WHERE id = $1`, [userId, role]);
}
