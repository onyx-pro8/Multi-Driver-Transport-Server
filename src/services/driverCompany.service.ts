import { pool } from "../database";
import { listDriverZones } from "./driverZone.service";
import type { DriverZoneResponse } from "../schemas/driverZone.schema";
import { notifyUsers } from "./notification.service";
import { userHasRole } from "./participants.service";

/**
 * Company accounts (Draft: "An account or company can have numerous
 * drivers"). Each driver keeps their own Safe Zone Patrol sign-in; the
 * company invites them and then sees their zones and jobs.
 */

export class DriverCompanyError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export interface CompanyMember {
  driver_user_id: number;
  full_name: string;
  email: string;
  phone: string;
  status: "invited" | "active";
  invited_at: string;
  joined_at: string | null;
  zone_count: number;
  active_jobs: number;
}

export interface CompanyMembership {
  company_user_id: number;
  company_name: string;
  owner_name: string;
  status: "invited" | "active";
  invited_at: string;
  joined_at: string | null;
}

export interface CompanyJob {
  order_id: number;
  tracking_status: string;
  segment_id: number;
  segment_index: number;
  driver_user_id: number;
  driver_name: string;
  final_cost: number | null;
  currency: string;
  confirmation_status: string | null;
  leg_status: string | null;
  created_at: string;
}

function iso(value: unknown): string | null {
  return value ? new Date(String(value)).toISOString() : null;
}

async function assertCompany(companyUserId: number): Promise<void> {
  if (!(await userHasRole(companyUserId, "driver"))) {
    throw new DriverCompanyError("Only Driver accounts can manage company drivers", 403);
  }
}

async function activeMemberIds(companyUserId: number): Promise<number[]> {
  const result = await pool.query(
    `SELECT driver_user_id FROM driver_company_members WHERE company_user_id = $1 AND status = 'active'`,
    [companyUserId]
  );
  return result.rows.map((row) => Number(row.driver_user_id));
}

export async function inviteDriver(companyUserId: number, email: string): Promise<CompanyMember[]> {
  await assertCompany(companyUserId);
  const target = await pool.query(
    `SELECT id, full_name FROM users WHERE LOWER(email) = LOWER($1) AND is_active`,
    [email.trim()]
  );
  const driver = target.rows[0];
  if (!driver) throw new DriverCompanyError("No MDTMS account uses that email", 404);
  const driverId = Number(driver.id);
  if (driverId === companyUserId) throw new DriverCompanyError("You can't invite yourself");
  if (!(await userHasRole(driverId, "driver"))) {
    throw new DriverCompanyError("That account has not joined as a Driver yet", 422);
  }
  const elsewhere = await pool.query(
    `SELECT company_user_id FROM driver_company_members
     WHERE driver_user_id = $1 AND status = 'active' AND company_user_id <> $2`,
    [driverId, companyUserId]
  );
  if (elsewhere.rows[0]) throw new DriverCompanyError("That driver already drives for another company", 409);

  const inserted = await pool.query(
    `INSERT INTO driver_company_members (company_user_id, driver_user_id)
     VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING driver_user_id`,
    [companyUserId, driverId]
  );
  if (inserted.rowCount) {
    const company = await pool.query(`SELECT company_name, full_name FROM users WHERE id = $1`, [companyUserId]);
    const name = String(company.rows[0]?.company_name || company.rows[0]?.full_name || "A company");
    await notifyUsers({
      user_ids: [driverId],
      type: "general",
      title: "Company invitation",
      body: `${name} invited you to drive for them on MDTMS.`,
      link: "/company",
    });
  }
  return listCompanyMembers(companyUserId);
}

export async function listCompanyMembers(companyUserId: number): Promise<CompanyMember[]> {
  const result = await pool.query(
    `SELECT m.driver_user_id, m.status, m.invited_at, m.joined_at,
            u.full_name, u.email, u.phone,
            (SELECT COUNT(*)::int FROM driver_zones z WHERE z.owner_user_id = m.driver_user_id) AS zone_count,
            (SELECT COUNT(DISTINCT rs.order_id)::int
               FROM route_selections rs
               JOIN orders o ON o.id = rs.order_id
               JOIN route_segment_costs sc ON sc.route_id = rs.selected_route_id
              WHERE sc.transporter_id = m.driver_user_id
                AND o.tracking_status NOT IN ('DELIVERED', 'REJECTED')) AS active_jobs
     FROM driver_company_members m
     JOIN users u ON u.id = m.driver_user_id
     WHERE m.company_user_id = $1
     ORDER BY m.status, u.full_name`,
    [companyUserId]
  );
  return result.rows.map((row) => ({
    driver_user_id: Number(row.driver_user_id),
    full_name: String(row.full_name),
    email: String(row.email),
    phone: String(row.phone ?? ""),
    status: row.status === "active" ? "active" : "invited",
    invited_at: iso(row.invited_at)!,
    joined_at: iso(row.joined_at),
    zone_count: Number(row.zone_count ?? 0),
    active_jobs: Number(row.active_jobs ?? 0),
  }));
}

export async function listMyCompanies(driverUserId: number): Promise<CompanyMembership[]> {
  const result = await pool.query(
    `SELECT m.company_user_id, m.status, m.invited_at, m.joined_at, u.company_name, u.full_name
     FROM driver_company_members m
     JOIN users u ON u.id = m.company_user_id
     WHERE m.driver_user_id = $1
     ORDER BY m.status, m.invited_at DESC`,
    [driverUserId]
  );
  return result.rows.map((row) => ({
    company_user_id: Number(row.company_user_id),
    company_name: String(row.company_name || row.full_name),
    owner_name: String(row.full_name),
    status: row.status === "active" ? "active" : "invited",
    invited_at: iso(row.invited_at)!,
    joined_at: iso(row.joined_at),
  }));
}

export async function respondToInvitation(
  driverUserId: number,
  companyUserId: number,
  accept: boolean
): Promise<CompanyMembership[]> {
  const invite = await pool.query(
    `SELECT status FROM driver_company_members WHERE company_user_id = $1 AND driver_user_id = $2`,
    [companyUserId, driverUserId]
  );
  if (!invite.rows[0]) throw new DriverCompanyError("Invitation not found", 404);
  if (invite.rows[0].status === "active") return listMyCompanies(driverUserId);
  if (!accept) {
    await pool.query(
      `DELETE FROM driver_company_members WHERE company_user_id = $1 AND driver_user_id = $2`,
      [companyUserId, driverUserId]
    );
    return listMyCompanies(driverUserId);
  }
  const elsewhere = await pool.query(
    `SELECT 1 FROM driver_company_members WHERE driver_user_id = $1 AND status = 'active'`,
    [driverUserId]
  );
  if (elsewhere.rows[0]) throw new DriverCompanyError("Leave your current company first", 409);
  await pool.query(
    `UPDATE driver_company_members SET status = 'active', joined_at = NOW()
     WHERE company_user_id = $1 AND driver_user_id = $2`,
    [companyUserId, driverUserId]
  );
  const driver = await pool.query(`SELECT full_name FROM users WHERE id = $1`, [driverUserId]);
  await notifyUsers({
    user_ids: [companyUserId],
    type: "general",
    title: "Driver joined your company",
    body: `${driver.rows[0]?.full_name ?? "A driver"} accepted your invitation.`,
    link: "/company",
  });
  return listMyCompanies(driverUserId);
}

/** The company removes a driver, or a driver leaves a company. */
export async function endMembership(companyUserId: number, driverUserId: number): Promise<void> {
  const result = await pool.query(
    `DELETE FROM driver_company_members WHERE company_user_id = $1 AND driver_user_id = $2`,
    [companyUserId, driverUserId]
  );
  if (!result.rowCount) throw new DriverCompanyError("Membership not found", 404);
}

export async function listMemberZones(
  companyUserId: number,
  driverUserId: number
): Promise<DriverZoneResponse[]> {
  const members = await activeMemberIds(companyUserId);
  if (!members.includes(driverUserId)) throw new DriverCompanyError("Driver is not in your company", 404);
  return listDriverZones({ userId: driverUserId, role: "driver" });
}

export async function listCompanyJobs(companyUserId: number): Promise<CompanyJob[]> {
  const members = await activeMemberIds(companyUserId);
  const ids = [companyUserId, ...members];
  const result = await pool.query(
    `SELECT o.id AS order_id, o.tracking_status, o.created_at,
            sc.id AS segment_id, sc.segment_index, sc.transporter_id, sc.final_cost, sc.currency,
            u.full_name AS driver_name, conf.status AS confirmation_status, conf.leg_status
     FROM route_selections rs
     JOIN orders o ON o.id = rs.order_id
     JOIN route_segment_costs sc ON sc.route_id = rs.selected_route_id
     JOIN users u ON u.id = sc.transporter_id
     LEFT JOIN segment_confirmations conf ON conf.segment_id = sc.id
     WHERE sc.transporter_id = ANY($1::int[])
     ORDER BY o.created_at DESC, sc.segment_index
     LIMIT 300`,
    [ids]
  );
  return result.rows.map((row) => ({
    order_id: Number(row.order_id),
    tracking_status: String(row.tracking_status ?? ""),
    segment_id: Number(row.segment_id),
    segment_index: Number(row.segment_index),
    driver_user_id: Number(row.transporter_id),
    driver_name: String(row.driver_name),
    final_cost: row.final_cost == null ? null : Number(row.final_cost),
    currency: String(row.currency ?? "USD"),
    confirmation_status: row.confirmation_status ? String(row.confirmation_status) : null,
    leg_status: row.leg_status ? String(row.leg_status) : null,
    created_at: iso(row.created_at)!,
  }));
}
