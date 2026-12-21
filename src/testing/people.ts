import { pool } from "../database";

let count = 0;

/**
 * Adds an account with these roles to the test database and returns its id. A
 * driver is approved by the System Admin unless `driver` says otherwise.
 */
export async function addPerson(
  roles: string[],
  options: { name?: string; joined?: Date; driver?: "pending" | "approved" | "rejected" } = {}
): Promise<number> {
  count += 1;
  const name = options.name ?? `Person ${count}`;
  const result = await pool.query(
    `INSERT INTO users (full_name, email, hashed_password, role, phone, address)
     VALUES ($1, $2, 'x', $3, '555-0100', '1 Test Street') RETURNING id`,
    [name, `person${count}-${process.pid}@example.test`, roles[0] ?? "receiver"]
  );
  const id = Number(result.rows[0].id);
  for (const role of roles) {
    await pool.query(`INSERT INTO user_roles (user_id, role, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [
      id,
      role,
      options.joined ?? new Date(Date.now() - 365 * 86400_000),
    ]);
  }
  if (roles.includes("driver")) {
    await pool.query(`INSERT INTO driver_approvals (user_id, status) VALUES ($1, $2)`, [id, options.driver ?? "approved"]);
  }
  return id;
}

/** The titles of the notifications somebody received, oldest first. */
export async function noticesOf(userId: number): Promise<string[]> {
  const result = await pool.query(`SELECT title FROM user_notifications WHERE user_id = $1 ORDER BY id`, [userId]);
  return result.rows.map((r) => String(r.title));
}
