import type { PoolClient } from "pg";

/**
 * Schema for payouts, card payments and the money records behind them.
 * Idempotent: safe to run on every start. Called from `ensureSchema`, after
 * the MDTMS tables, while the schema advisory lock is held.
 *
 * Bank details and identity papers are never stored here: Stripe keeps them.
 * MDTMS keeps the Stripe account number, its state, and the bank's name with
 * the last four digits.
 */
export async function ensurePaymentsSchema(client: PoolClient): Promise<void> {
  // ------------------------------------------------------------------
  // Registration for payouts. Test and live registrations are separate.
  // ------------------------------------------------------------------
  await client.query(`
    CREATE TABLE IF NOT EXISTS payout_accounts (
      user_id           INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      livemode          BOOLEAN     NOT NULL,
      stripe_account_id TEXT        UNIQUE,
      attempt           INTEGER     NOT NULL DEFAULT 1,
      status            TEXT        NOT NULL DEFAULT 'incomplete'
                        CHECK (status IN ('incomplete', 'in_review', 'active', 'restricted', 'closed')),
      details_submitted BOOLEAN     NOT NULL DEFAULT FALSE,
      transfers_active  BOOLEAN     NOT NULL DEFAULT FALSE,
      payouts_enabled   BOOLEAN     NOT NULL DEFAULT FALSE,
      payout_rules_set  BOOLEAN     NOT NULL DEFAULT FALSE,
      due_count         INTEGER     NOT NULL DEFAULT 0,
      checking_count    INTEGER     NOT NULL DEFAULT 0,
      due_by            TIMESTAMPTZ,
      disabled_reason   TEXT,
      bank_name         TEXT,
      bank_last4        TEXT,
      terms_version     TEXT,
      terms_accepted_at TIMESTAMPTZ,
      checked_at        TIMESTAMPTZ,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, livemode)
    );
  `);
  // The admin can let one person work without registering (for example, somebody outside Canada).
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS payout_exempt BOOLEAN NOT NULL DEFAULT FALSE;`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS payout_exempt_note TEXT;`);
  // One notice of each kind per person, each time the rule is switched on.
  await client.query(`
    CREATE TABLE IF NOT EXISTS payout_notices (
      user_id    INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind       TEXT        NOT NULL CHECK (kind IN ('start', 'reminder', 'off')),
      rule_since TIMESTAMPTZ NOT NULL,
      sent_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, kind, rule_since)
    );
  `);

  // ------------------------------------------------------------------
  // Messages from Stripe (webhooks): each is handled once, and tried again
  // when it fails. Only its number and type are kept, not its contents.
  // ------------------------------------------------------------------
  await client.query(`
    CREATE TABLE IF NOT EXISTS stripe_events (
      id          TEXT        PRIMARY KEY,
      type        TEXT        NOT NULL,
      livemode    BOOLEAN     NOT NULL,
      account     TEXT,
      object_id   TEXT,
      happened_at TIMESTAMPTZ NOT NULL,
      received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      status      TEXT        NOT NULL DEFAULT 'waiting'
                  CHECK (status IN ('waiting', 'working', 'done', 'failed')),
      attempts    INTEGER     NOT NULL DEFAULT 0,
      try_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      error       TEXT,
      done_at     TIMESTAMPTZ
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_stripe_events_open ON stripe_events (try_at) WHERE status <> 'done';`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_stripe_events_received ON stripe_events (received_at DESC);`);

  await ensureLedger(client);
}

/**
 * The money record: double-entry, in whole cents, and only ever added to.
 * Each entry is a plus (debit) or a minus (credit), and the entries of one
 * transaction always add up to zero. The database itself refuses changes,
 * deletions and transactions that do not balance.
 */
async function ensureLedger(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ledger_transactions (
      id         BIGSERIAL   PRIMARY KEY,
      reference  TEXT        NOT NULL UNIQUE,
      kind       TEXT        NOT NULL,
      livemode   BOOLEAN     NOT NULL,
      order_id   INTEGER     REFERENCES orders(id),
      note       TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_ledger_transactions_order ON ledger_transactions (order_id);`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS ledger_entries (
      id             BIGSERIAL PRIMARY KEY,
      transaction_id BIGINT    NOT NULL REFERENCES ledger_transactions(id),
      account        TEXT      NOT NULL,
      user_id        INTEGER   REFERENCES users(id),
      amount_cents   BIGINT    NOT NULL CHECK (amount_cents <> 0)
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_ledger_entries_transaction ON ledger_entries (transaction_id);`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_ledger_entries_account ON ledger_entries (account, user_id);`);

  await client.query(`
    CREATE OR REPLACE FUNCTION mdtms_ledger_is_final() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'The money record is never changed. Add a correcting transaction instead.';
    END $$;
  `);
  await client.query(`
    CREATE OR REPLACE FUNCTION mdtms_ledger_balances() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF (SELECT SUM(amount_cents) FROM ledger_entries WHERE transaction_id = NEW.transaction_id) <> 0 THEN
        RAISE EXCEPTION 'Ledger transaction % does not balance', NEW.transaction_id;
      END IF;
      RETURN NULL;
    END $$;
  `);
  for (const table of ["ledger_transactions", "ledger_entries"]) {
    await addTrigger(client, `${table}_final`, table, `BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION mdtms_ledger_is_final()`);
    await addTrigger(client, `${table}_kept`, table, `BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION mdtms_ledger_is_final()`);
  }
  await addTrigger(
    client,
    "ledger_entries_balance",
    "ledger_entries",
    "AFTER INSERT ON ledger_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION mdtms_ledger_balances()",
    "CONSTRAINT TRIGGER"
  );
}

/** Adds a trigger once; creating it again would lock the table at every start. */
async function addTrigger(client: PoolClient, name: string, table: string, rest: string, what = "TRIGGER"): Promise<void> {
  const found = await client.query(`SELECT 1 FROM pg_trigger WHERE tgname = $1 AND tgrelid = $2::regclass`, [name, table]);
  if (!found.rows[0]) await client.query(`CREATE ${what} ${name} ${rest};`);
}
