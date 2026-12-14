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
  await ensureCardPayments(client);
  await ensureDecisions(client);
  await ensurePayouts(client);
}

/**
 * Card payments by buyers, what each person earns from them, and money sent
 * back. The amounts of a payment are fixed when the buyer pays: later changes
 * to routes, prices or settings never touch them.
 */
async function ensureCardPayments(client: PoolClient): Promise<void> {
  // TRUE: the buyer pays this order by card inside MDTMS. FALSE with "online": seller and buyer arrange it themselves.
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS card_payment BOOLEAN NOT NULL DEFAULT FALSE;`);
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS card_due_since TIMESTAMPTZ;`);
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS card_reminded_at TIMESTAMPTZ;`);

  await client.query(`
    CREATE TABLE IF NOT EXISTS card_payments (
      id                SERIAL      PRIMARY KEY,
      order_id          INTEGER     NOT NULL REFERENCES orders(id),
      livemode          BOOLEAN     NOT NULL,
      status            TEXT        NOT NULL DEFAULT 'creating'
                        CHECK (status IN ('creating', 'open', 'paid', 'stray', 'expired', 'failed')),
      amount_cents      INTEGER     NOT NULL CHECK (amount_cents > 0),
      goods_cents       INTEGER     NOT NULL,
      lines             JSONB       NOT NULL,
      route_id          INTEGER,
      session_id        TEXT        UNIQUE,
      session_url       TEXT,
      expires_at        TIMESTAMPTZ,
      payment_intent_id TEXT,
      charge_id         TEXT        UNIQUE,
      fee_cents         INTEGER,
      refunded_cents    INTEGER     NOT NULL DEFAULT 0,
      cancel_handled    BOOLEAN     NOT NULL DEFAULT FALSE,
      error             TEXT,
      checked_at        TIMESTAMPTZ,
      paid_at           TIMESTAMPTZ,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  // One payment page at a time, and never a second one for a paid order.
  await client.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_card_payments_current ON card_payments (order_id, livemode)
     WHERE status IN ('creating', 'open', 'paid');`
  );
  await client.query(`CREATE INDEX IF NOT EXISTS idx_card_payments_order ON card_payments (order_id);`);
  // When MDTMS last looked whether somebody finished a job on this order.
  await client.query(`ALTER TABLE card_payments ADD COLUMN IF NOT EXISTS shares_checked_at TIMESTAMPTZ;`);

  // One line per job: the goods, each driver's leg, each storage.
  await client.query(`
    CREATE TABLE IF NOT EXISTS earning_allocations (
      id              SERIAL      PRIMARY KEY,
      card_payment_id INTEGER     NOT NULL REFERENCES card_payments(id),
      order_id        INTEGER     NOT NULL REFERENCES orders(id),
      livemode        BOOLEAN     NOT NULL,
      task_id         TEXT        NOT NULL,
      kind            TEXT        NOT NULL CHECK (kind IN ('goods', 'transport', 'storage')),
      payee_user_id   INTEGER     NOT NULL REFERENCES users(id),
      label           TEXT        NOT NULL,
      segment_index   INTEGER,
      booking_id      INTEGER,
      amount_cents    INTEGER     NOT NULL CHECK (amount_cents > 0),
      unused_cents    INTEGER     NOT NULL DEFAULT 0 CHECK (unused_cents >= 0),
      refunded_cents  INTEGER     NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
      status          TEXT        NOT NULL DEFAULT 'waiting'
                      CHECK (status IN ('waiting', 'ready', 'releasing', 'released', 'cancelled')),
      milestone_at    TIMESTAMPTZ,
      eligible_at     TIMESTAMPTZ,
      transfer_id     TEXT        UNIQUE,
      reversed_cents  INTEGER     NOT NULL DEFAULT 0 CHECK (reversed_cents >= 0),
      attempt         INTEGER     NOT NULL DEFAULT 1,
      failures        INTEGER     NOT NULL DEFAULT 0,
      try_at          TIMESTAMPTZ,
      error           TEXT,
      released_at     TIMESTAMPTZ,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (card_payment_id, task_id),
      CHECK (unused_cents + refunded_cents <= amount_cents)
    );
  `);
  // The Stripe account a share was sent to: people can open a new one later.
  await client.query(`ALTER TABLE earning_allocations ADD COLUMN IF NOT EXISTS account_id TEXT;`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_earning_allocations_payee ON earning_allocations (payee_user_id, created_at DESC);`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_earning_allocations_order ON earning_allocations (order_id);`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_earning_allocations_open ON earning_allocations (eligible_at) WHERE status IN ('ready', 'releasing');`);

  // Reasons not to release money yet. Without a share it stops the whole order. Only the System Admin lifts one.
  await client.query(`
    CREATE TABLE IF NOT EXISTS order_holds (
      id            SERIAL      PRIMARY KEY,
      order_id      INTEGER     NOT NULL REFERENCES orders(id),
      allocation_id INTEGER     REFERENCES earning_allocations(id),
      kind          TEXT        NOT NULL CHECK (kind IN ('buyer', 'pitstop', 'dispute', 'admin', 'leg')),
      reason        TEXT        NOT NULL,
      reference     TEXT,
      created_by    INTEGER     REFERENCES users(id) ON DELETE SET NULL,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      lifted_at     TIMESTAMPTZ,
      lifted_by     INTEGER     REFERENCES users(id) ON DELETE SET NULL,
      lift_note     TEXT
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_order_holds_open ON order_holds (order_id) WHERE lifted_at IS NULL;`);
  await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_order_holds_reference ON order_holds (kind, reference) WHERE reference IS NOT NULL;`);

  // Money going back to the buyer's card.
  await client.query(`
    CREATE TABLE IF NOT EXISTS refunds (
      id               SERIAL      PRIMARY KEY,
      card_payment_id  INTEGER     NOT NULL REFERENCES card_payments(id),
      order_id         INTEGER     NOT NULL REFERENCES orders(id),
      livemode         BOOLEAN     NOT NULL,
      kind             TEXT        NOT NULL CHECK (kind IN ('stray', 'cancelled', 'storage', 'decision')),
      amount_cents     INTEGER     NOT NULL CHECK (amount_cents > 0),
      reason           TEXT,
      status           TEXT        NOT NULL DEFAULT 'ready'
                       CHECK (status IN ('collecting', 'ready', 'sending', 'sent', 'done', 'failed')),
      stripe_refund_id TEXT        UNIQUE,
      attempt          INTEGER     NOT NULL DEFAULT 1,
      failures         INTEGER     NOT NULL DEFAULT 0,
      try_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      error            TEXT,
      created_by       INTEGER     REFERENCES users(id) ON DELETE SET NULL,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      done_at          TIMESTAMPTZ
    );
  `);
  // How the System Admin paid the buyer after the bank had sent the refund back.
  await client.query(`ALTER TABLE refunds ADD COLUMN IF NOT EXISTS paid_otherwise TEXT;`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_refunds_order ON refunds (order_id);`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_refunds_open ON refunds (try_at) WHERE status IN ('collecting', 'ready', 'sending');`);

  // The buyer's 6 digits that prove the delivery. Shown to the buyer only.
  await client.query(`
    CREATE TABLE IF NOT EXISTS delivery_codes (
      order_id   INTEGER     PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
      code       TEXT        NOT NULL,
      attempts   INTEGER     NOT NULL DEFAULT 0,
      used_at    TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

/** Payments a buyer's bank disputes, and money the System Admin takes from people's shares. */
async function ensureDecisions(client: PoolClient): Promise<void> {
  // An order cancelled after the goods had left: set when the System Admin has decided who is still paid.
  await client.query(`ALTER TABLE card_payments ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ;`);

  await client.query(`
    CREATE TABLE IF NOT EXISTS payment_disputes (
      id                SERIAL      PRIMARY KEY,
      stripe_dispute_id TEXT        NOT NULL UNIQUE,
      card_payment_id   INTEGER     NOT NULL REFERENCES card_payments(id),
      order_id          INTEGER     NOT NULL REFERENCES orders(id),
      livemode          BOOLEAN     NOT NULL,
      amount_cents      INTEGER     NOT NULL,
      reason            TEXT,
      status            TEXT        NOT NULL,
      outcome           TEXT        CHECK (outcome IN ('won', 'lost')),
      answer_by         TIMESTAMPTZ,
      checked_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      closed_at         TIMESTAMPTZ
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_payment_disputes_order ON payment_disputes (order_id);`);

  // What a decision takes from one person's share ("share": not released yet, "transfer": from their Stripe
  // account) or what MDTMS pays itself ("platform"). Without a refund it covers money the buyer already got back.
  await client.query(`
    CREATE TABLE IF NOT EXISTS deductions (
      id            SERIAL      PRIMARY KEY,
      order_id      INTEGER     NOT NULL REFERENCES orders(id),
      livemode      BOOLEAN     NOT NULL,
      refund_id     INTEGER     REFERENCES refunds(id),
      allocation_id INTEGER     REFERENCES earning_allocations(id),
      source        TEXT        NOT NULL CHECK (source IN ('share', 'transfer', 'platform')),
      covers        TEXT        NOT NULL CHECK (covers IN ('refund', 'refund_losses', 'dispute_losses')),
      amount_cents  INTEGER     NOT NULL CHECK (amount_cents > 0),
      reason        TEXT        NOT NULL,
      status        TEXT        NOT NULL CHECK (status IN ('ready', 'sending', 'done', 'given_up')),
      reversal_id   TEXT        UNIQUE,
      attempt       INTEGER     NOT NULL DEFAULT 1,
      failures      INTEGER     NOT NULL DEFAULT 0,
      try_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      error         TEXT,
      created_by    INTEGER     REFERENCES users(id) ON DELETE SET NULL,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_deductions_order ON deductions (order_id);`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_deductions_open ON deductions (try_at) WHERE status IN ('ready', 'sending');`);
}

/** Money on its way from people's Stripe accounts to their banks. */
async function ensurePayouts(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS payouts (
      id               SERIAL      PRIMARY KEY,
      user_id          INTEGER     NOT NULL REFERENCES users(id),
      livemode         BOOLEAN     NOT NULL,
      kind             TEXT        NOT NULL CHECK (kind IN ('weekly', 'withdraw', 'stripe')),
      run_date         DATE,
      account_id       TEXT        NOT NULL,
      bank_name        TEXT,
      bank_last4       TEXT,
      amount_cents     INTEGER     NOT NULL CHECK (amount_cents > 0),
      status           TEXT        NOT NULL DEFAULT 'ready'
                       CHECK (status IN ('ready', 'sending', 'sent', 'paid', 'failed', 'canceled')),
      steps            INTEGER     NOT NULL DEFAULT 1,
      stripe_payout_id TEXT        UNIQUE,
      arrival_date     TIMESTAMPTZ,
      attempt          INTEGER     NOT NULL DEFAULT 1,
      failures         INTEGER     NOT NULL DEFAULT 0,
      try_at           TIMESTAMPTZ DEFAULT NOW(),
      failure_code     TEXT,
      error            TEXT,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      done_at          TIMESTAMPTZ
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_payouts_user ON payouts (user_id, created_at DESC);`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_payouts_due ON payouts (try_at) WHERE try_at IS NOT NULL;`);
  // One at a time for each person, and once in each weekly run.
  await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_payouts_one_open ON payouts (user_id, livemode) WHERE status IN ('ready', 'sending');`);
  await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_payouts_run ON payouts (user_id, livemode, run_date) WHERE run_date IS NOT NULL;`);

  // The weekly run, so a restart continues it and never starts it twice.
  await client.query(`
    CREATE TABLE IF NOT EXISTS payout_runs (
      run_date    DATE        NOT NULL,
      livemode    BOOLEAN     NOT NULL,
      started_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      finished_at TIMESTAMPTZ,
      PRIMARY KEY (run_date, livemode)
    );
  `);
  await client.query(`ALTER TABLE payout_accounts ADD COLUMN IF NOT EXISTS last_run DATE;`);

  // The one-time code for a withdrawal (only its hash), and wrong tries.
  await client.query(`
    CREATE TABLE IF NOT EXISTS withdraw_checks (
      user_id      INTEGER     PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      code_hash    TEXT,
      code_sent_at TIMESTAMPTZ,
      tries        INTEGER     NOT NULL DEFAULT 0,
      tries_since  TIMESTAMPTZ
    );
  `);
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
