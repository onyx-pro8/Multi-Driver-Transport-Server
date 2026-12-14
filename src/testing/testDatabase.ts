import { Client } from "pg";

/**
 * A fresh, empty database on this computer for one test file.
 *
 * Import this file before anything else: it points DATABASE_URL away from
 * .env, which may name the real database. Without MDTMS_TEST_DATABASE_URL, or
 * when that is not on this computer, the address leads nowhere and the tests
 * that need a database are skipped.
 *
 *   MDTMS_TEST_DATABASE_URL=postgresql://user:password@localhost:5432/postgres
 */

const admin = process.env.MDTMS_TEST_DATABASE_URL ?? "";
const name = `mdtms_test_${process.pid}_${Date.now().toString(36)}`;

function isOnThisComputer(url: string): boolean {
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

export const hasTestDatabase = isOnThisComputer(admin);

function withDatabase(url: string, database: string): string {
  const out = new URL(url);
  out.pathname = `/${database}`;
  return out.toString();
}

process.env.DATABASE_URL = hasTestDatabase ? withDatabase(admin, name) : "postgresql://nobody:nothing@127.0.0.1:1/none";
for (const key of ["PGHOST", "PGSSLMODE", "DATABASE_SSL"]) process.env[key] = "";
// Nor may a test use the real Stripe, Safe Zone Patrol or photo accounts.
for (const key of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_CONNECT_WEBHOOK_SECRET", "STRIPE_ALLOW_LIVE", "STRIPE_LOCAL_API"]) process.env[key] = "";
for (const key of ["SZP_API_URL", "SZP_CONNECT_URL", "SZP_CLIENT_SECRET", "CLOUDINARY_URL", "GOOGLE_MAPS_API_KEY", "ROAD_ROUTING_URL"]) process.env[key] = "";
process.env.MDTMS_PUBLIC_URL = "https://mdtms.example.test";

/** Say this as the `skip` option of tests that need a database. */
export const needsDatabase = hasTestDatabase ? false : "set MDTMS_TEST_DATABASE_URL to a database on this computer";

async function asAdmin(sql: string): Promise<void> {
  const client = new Client({ connectionString: admin });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** Creates the database with every table. */
export async function openTestDatabase(): Promise<void> {
  if (!hasTestDatabase) return;
  await asAdmin(`CREATE DATABASE ${name}`);
  const { ensureSchema } = await import("../database");
  await ensureSchema();
}

export async function closeTestDatabase(): Promise<void> {
  if (!hasTestDatabase) return;
  const { pool } = await import("../database");
  // Notices are sent without waiting for them; let the last ones finish.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await pool.end();
  await asAdmin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}
