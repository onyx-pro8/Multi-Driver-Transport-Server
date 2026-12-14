import type { PoolClient } from "pg";
import { pool } from "../database";

/**
 * The money record. Every movement of card money is written here once, as a
 * transaction whose entries add up to zero, and never changed afterwards.
 *
 * An entry's amount is in cents: plus = money that came in or is owed to MDTMS,
 * minus = money MDTMS owes somebody or earned.
 */

export const LEDGER_ACCOUNTS = {
  /** The platform's own balance at Stripe. */
  stripe_balance: "Money at Stripe",
  /** Money already moved to people's own Stripe accounts, not yet at their bank. */
  connected_balance: "Money in people's Stripe accounts",
  /** Owed to a person, waiting for the job to finish or for the release time. */
  payee_pending: "Owed to people, not released",
  /** Released to a person: they can withdraw it. */
  payee_available: "Owed to people, released",
  /** Set aside while it travels to a person's bank. */
  payee_in_payout: "On its way to people's banks",
  /** Set aside while it is taken back for a refund. */
  payee_returning: "Being taken back for refunds",
  /** Storage the buyer paid in advance, not used yet. */
  storage_held: "Storage paid in advance",
  /** Owed to buyers: refunds not yet sent. */
  refunds_payable: "Refunds to send",
  /** Refunds the platform paid from its own bank, after the buyer's bank had sent them back. */
  paid_outside: "Paid by the platform outside Stripe",
  platform_revenue: "Platform income",
  stripe_fees: "Stripe's fees",
  /** Refunds the platform paid out of its own pocket. */
  refund_losses: "Refunds paid by the platform",
  /** Taken back by a buyer's bank until a dispute is decided. */
  disputes_open: "Held by banks (disputes)",
  dispute_losses: "Disputes lost",
} as const;

export type LedgerAccount = keyof typeof LEDGER_ACCOUNTS;

export interface LedgerLine {
  account: LedgerAccount;
  /** Whose money, for the payee accounts. */
  user_id?: number;
  amount_cents: number;
}

type Db = Pick<PoolClient, "query">;

/**
 * Writes one transaction, inside the caller's database transaction. `reference`
 * names the event ("payment:12"), so writing the same event twice does nothing;
 * returns false then.
 */
export async function postLedger(
  db: Db,
  input: { reference: string; kind: string; livemode: boolean; order_id?: number | null; note?: string | null; lines: LedgerLine[] }
): Promise<boolean> {
  const lines = input.lines.filter((l) => l.amount_cents !== 0);
  if (lines.length === 0) return false;
  const total = lines.reduce((sum, l) => sum + l.amount_cents, 0);
  if (total !== 0 || lines.some((l) => !Number.isInteger(l.amount_cents))) {
    throw new Error(`Ledger transaction ${input.reference} does not balance (${total} cents)`);
  }
  const transaction = await db.query(
    `INSERT INTO ledger_transactions (reference, kind, livemode, order_id, note) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (reference) DO NOTHING RETURNING id`,
    [input.reference, input.kind, input.livemode, input.order_id ?? null, input.note ?? null]
  );
  if (!transaction.rows[0]) return false;
  await db.query(
    `INSERT INTO ledger_entries (transaction_id, account, user_id, amount_cents)
     SELECT $1, x.account, x.user_id, x.amount FROM unnest($2::text[], $3::int[], $4::bigint[]) AS x(account, user_id, amount)`,
    [transaction.rows[0].id, lines.map((l) => l.account), lines.map((l) => l.user_id ?? null), lines.map((l) => l.amount_cents)]
  );
  return true;
}

export interface PayeeBalances {
  pending_cents: number;
  available_cents: number;
  in_payout_cents: number;
  returning_cents: number;
}

/** What MDTMS owes one person, from the record. */
export async function payeeBalances(db: Db, userId: number, livemode: boolean): Promise<PayeeBalances> {
  const result = await db.query(
    `SELECT e.account, -SUM(e.amount_cents)::bigint AS cents
     FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
     WHERE e.user_id = $1 AND t.livemode = $2 AND e.account IN ('payee_pending', 'payee_available', 'payee_in_payout', 'payee_returning')
     GROUP BY e.account`,
    [userId, livemode]
  );
  const of = (account: LedgerAccount) => Number(result.rows.find((r) => r.account === account)?.cents ?? 0);
  return {
    pending_cents: of("payee_pending"), available_cents: of("payee_available"), in_payout_cents: of("payee_in_payout"), returning_cents: of("payee_returning"),
  };
}

/** The total of one account for one order. Signs as stored. */
export async function orderTotal(db: Db, order: { order_id: number; livemode: boolean }, account: LedgerAccount): Promise<number> {
  const result = await db.query(
    `SELECT COALESCE(SUM(e.amount_cents), 0)::bigint AS cents
     FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
     WHERE t.order_id = $1 AND t.livemode = $2 AND e.account = $3`,
    [order.order_id, order.livemode, account]
  );
  return Number(result.rows[0].cents);
}

/** The total of every account, for the admin's overview. Signs as stored. */
export async function accountTotals(livemode: boolean, db: Db = pool): Promise<Record<LedgerAccount, number>> {
  const result = await db.query(
    `SELECT e.account, SUM(e.amount_cents)::bigint AS cents
     FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
     WHERE t.livemode = $1 GROUP BY e.account`,
    [livemode]
  );
  const totals = Object.fromEntries(Object.keys(LEDGER_ACCOUNTS).map((k) => [k, 0])) as Record<LedgerAccount, number>;
  for (const row of result.rows) totals[String(row.account) as LedgerAccount] = Number(row.cents);
  return totals;
}

/** Runs work in one database transaction: all of it is saved, or none. */
export async function inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
