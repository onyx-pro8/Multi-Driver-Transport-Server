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
}
