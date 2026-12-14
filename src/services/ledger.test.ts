import { closeTestDatabase, needsDatabase, openTestDatabase } from "../testing/testDatabase";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ensureSchema, pool } from "../database";
import { addPerson } from "../testing/people";
import { accountTotals, inTransaction, payeeBalances, postLedger } from "./ledger.service";

before(openTestDatabase);
after(closeTestDatabase);

test("money is written once, balances, and shows what each person is owed", { skip: needsDatabase }, async () => {
  const [a, b] = [await addPerson(["sender"]), await addPerson(["driver"])];
  const payment = {
    reference: "payment:1", kind: "payment", livemode: false,
    lines: [
      { account: "stripe_balance" as const, amount_cents: 1000 },
      { account: "payee_pending" as const, user_id: a, amount_cents: -700 },
      { account: "payee_pending" as const, user_id: b, amount_cents: -200 },
      { account: "platform_revenue" as const, amount_cents: -100 },
      { account: "storage_held" as const, amount_cents: 0 },
    ],
  };
  assert.equal(await inTransaction((c) => postLedger(c, payment)), true);
  assert.equal(await inTransaction((c) => postLedger(c, payment)), false);
  assert.deepEqual(await payeeBalances(pool, a, false), { pending_cents: 700, available_cents: 0, in_payout_cents: 0, returning_cents: 0 });
  assert.deepEqual(await payeeBalances(pool, a, true), { pending_cents: 0, available_cents: 0, in_payout_cents: 0, returning_cents: 0 });
  const totals = await accountTotals(false);
  assert.equal(totals.stripe_balance, 1000);
  assert.equal(Object.values(totals).reduce((x, y) => x + y, 0), 0);
});

test("the database refuses changes, deletions and transactions that do not balance", { skip: needsDatabase }, async () => {
  await assert.rejects(
    inTransaction((c) => postLedger(c, { reference: "bad", kind: "x", livemode: false, lines: [{ account: "stripe_balance", amount_cents: 5 }] })),
    /does not balance/
  );
  for (const sql of [
    "UPDATE ledger_entries SET amount_cents = 1",
    "DELETE FROM ledger_entries",
    "TRUNCATE ledger_entries",
    "UPDATE ledger_transactions SET note = 'x'",
    "DELETE FROM ledger_transactions",
  ]) {
    await assert.rejects(pool.query(sql), /never changed/, sql);
  }
  // Around the service, straight into the tables.
  await assert.rejects(
    inTransaction(async (c) => {
      const t = await c.query(`INSERT INTO ledger_transactions (reference, kind, livemode) VALUES ('direct', 'x', FALSE) RETURNING id`);
      await c.query(`INSERT INTO ledger_entries (transaction_id, account, amount_cents) VALUES ($1, 'stripe_balance', 5)`, [t.rows[0].id]);
    }),
    /does not balance/
  );
  // Starting the server again changes nothing.
  await ensureSchema();
  await assert.rejects(pool.query("DELETE FROM ledger_entries"), /never changed/);
});
