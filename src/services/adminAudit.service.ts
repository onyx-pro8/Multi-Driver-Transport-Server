import type { PoolClient } from "pg";
import { pool } from "../database";

/**
 * What the System Admin changed, by whom and when. Entries are only added,
 * never edited, so an order or account keeps a full record of admin changes.
 */

export type AuditTarget = "order" | "user" | "settings";

export interface AuditEntry {
  id: number;
  admin_id: number | null;
  admin_name: string | null;
  target_type: AuditTarget;
  target_id: number | null;
  action: string;
  summary: string;
  details: Record<string, unknown>;
  created_at: string;
}

export async function logAdminAction(
  input: {
    adminId: number;
    targetType: AuditTarget;
    targetId: number | null;
    action: string;
    summary: string;
    details?: Record<string, unknown>;
  },
  db: Pick<PoolClient, "query"> = pool
): Promise<void> {
  await db.query(
    `INSERT INTO admin_audit_log (admin_user_id, target_type, target_id, action, summary, details)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      input.adminId,
      input.targetType,
      input.targetId,
      input.action,
      input.summary.slice(0, 500),
      JSON.stringify(input.details ?? {}),
    ]
  );
}

export async function listAuditEntries(filter: {
  targetType?: AuditTarget;
  targetId?: number;
  limit?: number;
}): Promise<AuditEntry[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  if (filter.targetType) {
    params.push(filter.targetType);
    where.push(`a.target_type = $${params.length}`);
  }
  if (filter.targetId != null) {
    params.push(filter.targetId);
    where.push(`a.target_id = $${params.length}`);
  }
  params.push(Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 200));
  const result = await pool.query(
    `SELECT a.*, u.full_name AS admin_name
     FROM admin_audit_log a
     LEFT JOIN users u ON u.id = a.admin_user_id
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT $${params.length}`,
    params
  );
  return result.rows.map((r) => ({
    id: Number(r.id),
    admin_id: r.admin_user_id == null ? null : Number(r.admin_user_id),
    admin_name: r.admin_name == null ? null : String(r.admin_name),
    target_type: String(r.target_type) as AuditTarget,
    target_id: r.target_id == null ? null : Number(r.target_id),
    action: String(r.action),
    summary: String(r.summary),
    details: r.details && typeof r.details === "object" ? (r.details as Record<string, unknown>) : {},
    created_at: new Date(r.created_at).toISOString(),
  }));
}
