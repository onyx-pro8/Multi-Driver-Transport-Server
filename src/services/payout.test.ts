import { closeTestDatabase, needsDatabase, openTestDatabase } from "../testing/testDatabase";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { pool } from "../database";
import { openMarket, type Market } from "../testing/market";
import { assertBooksMatch, deliverMessages, earn, openForCards } from "../testing/payments";
import { noticesOf } from "../testing/people";
import { StripeStandIn } from "../testing/stripeStandIn";
import { payeeBalances } from "./ledger.service";
import {
  getWithdrawOffer, listPayouts, payoutFailureText, runDates, runWeeklyPayouts, startWithNextPayoutDay, sweepPayouts, withdraw,
} from "./payout.service";
import { updatePaymentSettings } from "./paymentSettings.service";
import { hashPassword } from "./password.service";
import { checkWithdrawProof, sendWithdrawCode } from "./withdrawCheck.service";

const stripe = new StripeStandIn();
const PASSWORD = "apples and pears";
let m: Market;

before(async () => {
  await openTestDatabase();
  await stripe.start();
  stripe.useInThisProcess();
});
after(async () => {
  await stripe.stop();
  await closeTestDatabase();
});
beforeEach(async () => {
  if (needsDatabase) return;
  // Nobody from an earlier test takes part, and this week's run is behind us.
  await pool.query(`UPDATE payout_accounts SET status = 'closed'`);
  await runWeeklyPayouts();
  m = await openMarket();
  await openForCards(stripe, m);
  await updatePaymentSettings({ weekly_payouts: true, minimum_payout: 10, payout_weekday: "friday" });
  await pool.query(`UPDATE users SET hashed_password = $2 WHERE id = ANY($1::int[])`, [[m.seller, ...m.drivers, m.pitstop], await hashPassword(PASSWORD)]);
});

const accountOf = async (userId: number) =>
  stripe.accounts.get((await pool.query(`SELECT stripe_account_id FROM payout_accounts WHERE user_id = $1`, [userId])).rows[0].stripe_account_id)!;
const moneyOf = async (userId: number) => {
  const b = await payeeBalances(pool, userId, false);
  return [b.pending_cents, b.available_cents, b.in_payout_cents];
};
/** A lost answer is looked at again after ten minutes. */
const laterOn = () => pool.query(`UPDATE payouts SET try_at = NOW() WHERE try_at IS NOT NULL`);
const sentTo = async (userId: number) => {
  const { id } = await accountOf(userId);
  return [...stripe.payouts.values()].filter((p) => p.account === id);
};

test("the payout day starts at nine in Toronto", () => {
  // Friday 11 December 2026. Toronto is five hours behind in winter and four in summer.
  assert.deepEqual(runDates(new Date("2026-12-11T13:59:00Z"), "friday"), { last: "2026-12-04", next: "2026-12-11" });
  assert.deepEqual(runDates(new Date("2026-12-11T14:00:00Z"), "friday"), { last: "2026-12-11", next: "2026-12-18" });
  assert.deepEqual(runDates(new Date("2026-12-12T03:00:00Z"), "friday"), { last: "2026-12-11", next: "2026-12-18" }, "still Friday evening there");
  assert.deepEqual(runDates(new Date("2026-07-03T12:59:00Z"), "friday"), { last: "2026-06-26", next: "2026-07-03" });
  assert.deepEqual(runDates(new Date("2026-07-03T13:00:00Z"), "friday"), { last: "2026-07-03", next: "2026-07-10" });
  // Over the change to summer time, and over the new year.
  assert.deepEqual(runDates(new Date("2026-03-13T04:30:00Z"), "friday"), { last: "2026-03-06", next: "2026-03-13" });
  assert.deepEqual(runDates(new Date("2027-01-01T13:00:00Z"), "monday"), { last: "2026-12-28", next: "2027-01-04" });
});

test("reasons for a failed payout are in plain words", () => {
  assert.match(payoutFailureText("account_closed"), /Check your bank details/);
  assert.match(payoutFailureText("something_new"), /System Admin/);
  assert.match(payoutFailureText(null), /System Admin/);
});

test("withdrawing: set aside, sent, paid, and back again when the bank returns it", { skip: needsDatabase }, async () => {
  await earn(stripe, m);
  const [dan] = m.drivers;
  const [, earned] = await moneyOf(dan);
  assert.ok(earned >= 1000);
  // Paid by the buyer a moment ago: the money is not in the person's Stripe account yet.
  const early = await getWithdrawOffer(dan);
  assert.deepEqual([early.amount, early.arriving, early.minimum, early.fee], [0, earned / 100, 10, 0]);
  assert.match(early.reason!, /still on its way/);
  await assert.rejects(withdraw(dan, { password: PASSWORD }), /still on its way/);

  stripe.settle();
  const offer = await getWithdrawOffer(dan);
  assert.deepEqual(offer, { amount: earned / 100, arriving: 0, minimum: 10, fee: 0, bank: { name: "ROYAL BANK OF CANADA", last4: "6789" }, reason: null, szp_linked: false, code_waiting: false });
  await assert.rejects(withdraw(dan, { password: "wrong" }), (err: Error & { status?: number }) => err.status === 422 && /4 tries left/.test(err.message));
  assert.deepEqual(await moneyOf(dan), [0, earned, 0]);

  const sent = await withdraw(dan, { password: PASSWORD });
  assert.deepEqual([sent.status, sent.kind, sent.amount, sent.bank?.last4], ["on_its_way", "withdraw", earned / 100, "6789"]);
  assert.match(sent.arrives_on!, /^\d{4}-\d\d-\d\d$/);
  assert.deepEqual(await moneyOf(dan), [0, 0, earned]);
  await assert.rejects(withdraw(dan, { password: PASSWORD }), /no money to withdraw/);
  await deliverMessages(stripe);
  assert.equal((await listPayouts(dan)).length, 1, "Stripe's message is about the same payout");
  await assertBooksMatch(stripe);

  stripe.finishPayout(sent.reference!);
  await deliverMessages(stripe);
  assert.deepEqual([(await listPayouts(dan))[0].status, await moneyOf(dan)], ["paid", [0, 0, 0]]);
  await assertBooksMatch(stripe);

  // Days later the bank sends it back.
  stripe.finishPayout(sent.reference!, "failed");
  await deliverMessages(stripe);
  const [failed] = await listPayouts(dan);
  assert.equal(failed.status, "failed");
  assert.match(failed.note!, /Check your bank details on Stripe, then withdraw again\. The money is with you again\./);
  assert.deepEqual(await moneyOf(dan), [0, earned, 0]);
  const amount = `CA$${(earned / 100).toFixed(2)}`;
  assert.deepEqual((await noticesOf(dan)).slice(-4), [
    `${amount} is on its way to your bank`, `${amount} was paid to your bank`, "Your payout registration needs attention", `${amount} did not reach your bank`,
  ]);
  // No more until there is another bank account.
  assert.match((await getWithdrawOffer(dan)).reason!, /Finish your registration/);
  await assert.rejects(withdraw(dan, { password: PASSWORD }), /Finish your registration/);
  stripe.finishRegistration((await accountOf(dan)).id);
  await deliverMessages(stripe);
  const again = await withdraw(dan, { password: PASSWORD });
  stripe.finishPayout(again.reference!);
  await deliverMessages(stripe);
  assert.deepEqual((await listPayouts(dan)).map((p) => p.status), ["paid", "failed"]);
  await assertBooksMatch(stripe);
});

test("a lost answer never sends money twice", { skip: needsDatabase }, async () => {
  await earn(stripe, m);
  stripe.settle();
  const [dan, eve] = m.drivers;

  // Stripe did it, the answer got lost.
  stripe.failNext(/POST \/v1\/payouts$/, { after: true });
  const first = await withdraw(dan, { password: PASSWORD });
  assert.equal(first.status, "in_progress");
  assert.match(first.note!, /keeps checking/);
  assert.match((await getWithdrawOffer(dan)).reason!, /still being sent/);
  await sweepPayouts();
  assert.equal((await listPayouts(dan))[0].status, "in_progress", "left alone for ten minutes");
  await laterOn();
  await sweepPayouts();
  assert.deepEqual([(await listPayouts(dan))[0].status, (await sentTo(dan)).length], ["on_its_way", 1]);

  // It never reached Stripe: a new try, with a new key.
  stripe.failNext(/POST \/v1\/payouts$/);
  const second = await withdraw(eve, { password: PASSWORD });
  assert.equal(second.status, "in_progress");
  await laterOn();
  await sweepPayouts();
  assert.deepEqual([(await listPayouts(eve))[0].status, (await sentTo(eve)).length], ["on_its_way", 1]);
  assert.equal(stripe.calls.filter((c) => c.method === "POST" && c.path === "/v1/payouts").pop()!.key, `mdtms-payout-${second.id}-2`);

  // Stripe says no: the money is back at once, and the System Admin hears of a reason nobody knows.
  stripe.failNext(/POST \/v1\/payouts$/, { status: 400, code: "brand_new_reason" });
  const before = await moneyOf(m.seller);
  const refused = await withdraw(m.seller, { password: PASSWORD });
  assert.equal(refused.status, "failed");
  assert.match(refused.note!, /System Admin has been told/);
  assert.deepEqual(await moneyOf(m.seller), before);
  assert.ok((await noticesOf(m.admin)).includes(`Payout #${refused.id} failed`));
  await deliverMessages(stripe);
  await assertBooksMatch(stripe);
});

test("Stripe does not answer for half an hour: the System Admin is told", { skip: needsDatabase }, async () => {
  await earn(stripe, m);
  stripe.settle();
  stripe.failNext(/POST \/v1\/payouts$/);
  const started = await withdraw(m.seller, { password: PASSWORD });
  for (let i = 0; i < 2; i += 1) {
    stripe.failNext(/GET \/v1\/payouts$/);
    await laterOn();
    await sweepPayouts();
  }
  assert.ok((await noticesOf(m.admin)).includes(`Payout #${started.id} needs a look`));
  await laterOn();
  await sweepPayouts();
  assert.equal((await listPayouts(m.seller))[0].status, "on_its_way");
});

test("two withdrawals at the same moment: one of them goes out", { skip: needsDatabase }, async () => {
  await earn(stripe, m);
  stripe.settle();
  const both = await Promise.allSettled([withdraw(m.seller, { password: PASSWORD }), withdraw(m.seller, { password: PASSWORD })]);
  assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal((await sentTo(m.seller)).length, 1);
  await deliverMessages(stripe);
  await assertBooksMatch(stripe);
});

test("the weekly run pays everybody who has enough, once", { skip: needsDatabase }, async () => {
  await earn(stripe, m);
  stripe.settle();
  const people = [m.seller, ...m.drivers];
  const before = await Promise.all(people.map(moneyOf));
  // The smallest payout is above what the second driver has.
  await updatePaymentSettings({ minimum_payout: (before[2][1] + 1) / 100 });
  assert.ok(before[1][1] > before[2][1], "the first driver earned more");
  const friday = new Date("2030-01-04T15:00:00Z");
  await runWeeklyPayouts(friday, 1);
  await runWeeklyPayouts(friday, 1);
  await runWeeklyPayouts(friday, 10);
  await runWeeklyPayouts(friday, 10);
  assert.deepEqual(await Promise.all(people.map(async (id) => (await sentTo(id)).length)), [1, 1, 0]);
  const [weekly] = await listPayouts(m.seller);
  assert.deepEqual([weekly.kind, weekly.status], ["weekly", "on_its_way"]);
  assert.deepEqual(await moneyOf(m.drivers[1]), before[2]);

  // More money the same day waits for the next week.
  await earn(stripe, m);
  stripe.settle();
  await runWeeklyPayouts(new Date("2030-01-08T15:00:00Z"));
  assert.equal((await sentTo(m.seller)).length, 1);
  // The server slept on Friday and wakes up on Sunday.
  await runWeeklyPayouts(new Date("2030-01-13T15:00:00Z"));
  assert.equal((await sentTo(m.seller)).length, 2);
  await deliverMessages(stripe);
  await assertBooksMatch(stripe);
});

test("a new payout day starts with the next one", { skip: needsDatabase }, async () => {
  await earn(stripe, m);
  stripe.settle();
  const tuesday = new Date("2031-01-07T15:00:00Z");
  await startWithNextPayoutDay("monday", tuesday);
  await updatePaymentSettings({ payout_weekday: "monday" });
  await runWeeklyPayouts(tuesday);
  assert.equal((await sentTo(m.seller)).length, 0, "yesterday is not made up for");
  await runWeeklyPayouts(new Date("2031-01-13T15:00:00Z"));
  assert.equal((await sentTo(m.seller)).length, 1);
});

test("without weekly payouts only old money goes out, however little", { skip: needsDatabase }, async () => {
  await earn(stripe, m);
  stripe.settle();
  await updatePaymentSettings({ weekly_payouts: false, minimum_payout: 1000 });
  await runWeeklyPayouts(new Date("2030-02-01T15:00:00Z"));
  assert.equal((await sentTo(m.drivers[1])).length, 0);
  // Two months later. The money record itself cannot be changed, so the test looks from further back.
  await pool.query(`ALTER TABLE ledger_transactions DISABLE TRIGGER USER`);
  await pool.query(`UPDATE ledger_transactions SET created_at = created_at - INTERVAL '61 days'
                    WHERE id IN (SELECT transaction_id FROM ledger_entries WHERE user_id = $1)`, [m.drivers[1]]);
  await pool.query(`ALTER TABLE ledger_transactions ENABLE TRIGGER USER`);
  await runWeeklyPayouts(new Date("2030-02-08T15:00:00Z"));
  assert.deepEqual(await Promise.all([m.seller, ...m.drivers].map(async (id) => (await sentTo(id)).length)), [0, 0, 1]);
});

test("a person Stripe no longer accepts is left out of the run, and an outage only delays it", { skip: needsDatabase }, async () => {
  await earn(stripe, m);
  stripe.settle();
  stripe.changeAccount((await accountOf(m.seller)).id, { payouts_enabled: false, currently_due: ["external_account"] });
  const friday = new Date("2030-03-01T15:00:00Z");
  stripe.failNext(/GET \/v1\/balance$/);
  await runWeeklyPayouts(friday);
  assert.equal((await sentTo(m.seller)).length, 0, "Stripe was asked again before paying");
  const [dan, eve] = [await sentTo(m.drivers[0]), await sentTo(m.drivers[1])];
  assert.equal(dan.length + eve.length, 1, "one of them met the outage");
  await runWeeklyPayouts(friday);
  assert.deepEqual([(await sentTo(m.drivers[0])).length, (await sentTo(m.drivers[1])).length], [1, 1]);
});

test("a payout MDTMS did not start is written down too", { skip: needsDatabase }, async () => {
  await earn(stripe, m);
  stripe.settle();
  const account = await accountOf(m.seller);
  const [, available] = await moneyOf(m.seller);
  account.available -= 500;
  const payout = {
    id: "po_by_hand", object: "payout", amount: 500, currency: "cad", status: "in_transit", account: account.id, arrival_date: 1_900_000_000,
    failure_code: null, failure_message: null, metadata: {},
  };
  stripe.payouts.set(payout.id, payout);
  stripe.emit("payout.created", payout, account.id);
  stripe.emit("payout.updated", payout, account.id);
  stripe.emit("payout.created", { ...payout, id: "po_elsewhere" }, "acct_somebody_else");
  await deliverMessages(stripe);
  assert.deepEqual(await moneyOf(m.seller), [0, available - 500, 500]);
  const [view] = await listPayouts(m.seller);
  assert.deepEqual([view.kind, view.status, view.reference], ["stripe", "on_its_way", "po_by_hand"]);
  await assertBooksMatch(stripe);
  stripe.finishPayout("po_by_hand", "canceled");
  await deliverMessages(stripe);
  assert.deepEqual(await moneyOf(m.seller), [0, available, 0]);
  assert.equal((await listPayouts(m.seller))[0].status, "canceled");
  // The end of a payout whose message never came is looked up.
  stripe.payouts.set("po_quiet", { ...payout, id: "po_quiet", status: "in_transit" });
  account.available -= 500;
  stripe.emit("payout.created", stripe.payouts.get("po_quiet")!, account.id);
  await deliverMessages(stripe);
  stripe.finishPayout("po_quiet");
  stripe.takeMessages();
  await laterOn();
  await sweepPayouts();
  assert.equal((await listPayouts(m.seller)).find((p) => p.reference === "po_quiet")!.status, "paid");
  await assertBooksMatch(stripe);
});

test("the code from the Safe Zone Patrol app works once, for ten minutes, with five tries", { skip: needsDatabase }, async () => {
  const messages: string[] = [];
  let up = true;
  const szp = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    messages.push(String(JSON.parse(text).text));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ delivered: up, reason: "no app" }));
  });
  szp.listen(0, "127.0.0.1");
  await once(szp, "listening");
  const settings = { SZP_API_URL: `http://127.0.0.1:${(szp.address() as AddressInfo).port}`, SZP_CONNECT_URL: "https://szp.example.test/connect", SZP_CLIENT_SECRET: "test" };
  Object.assign(process.env, settings);
  try {
    const [dan] = m.drivers;
    const oneMinuteLater = () => pool.query(`UPDATE withdraw_checks SET code_sent_at = code_sent_at - INTERVAL '61 seconds' WHERE user_id = $1`, [dan]);
    const codeIn = () => /code is (\d{6})/.exec(messages[messages.length - 1])![1];
    assert.equal(await sendWithdrawCode(dan), false, "not linked to Safe Zone Patrol");
    await pool.query(`UPDATE users SET szp_subject_id = $2 WHERE id = $1`, [dan, `subject-${dan}`]);
    assert.equal(await sendWithdrawCode(dan), true);
    await assert.rejects(sendWithdrawCode(dan), /Wait a minute/);
    assert.equal((await getWithdrawOffer(dan)).code_waiting, true, "the page asks for that code when it is opened again");
    const code = codeIn();
    await assert.rejects(checkWithdrawProof(m.drivers[1], { code }), /wrong or too old/, "only for the person it was sent to");
    await checkWithdrawProof(dan, { code });
    await assert.rejects(checkWithdrawProof(dan, { code }), /wrong or too old/, "once only");
    assert.equal((await getWithdrawOffer(dan)).code_waiting, false);

    await oneMinuteLater();
    await sendWithdrawCode(dan);
    const old = codeIn();
    await pool.query(`UPDATE withdraw_checks SET code_sent_at = NOW() - INTERVAL '11 minutes', tries = 0 WHERE user_id = $1`, [dan]);
    await assert.rejects(checkWithdrawProof(dan, { code: old }), /too old/);

    await sendWithdrawCode(dan);
    const right = codeIn();
    const wrong = right === "000000" ? "000001" : "000000";
    const tries = await Promise.allSettled(Array.from({ length: 7 }, () => checkWithdrawProof(dan, { code: wrong })));
    assert.ok(tries.filter((t) => t.status === "rejected" && /Too many wrong tries/.test(String(t.reason))).length >= 2);
    await assert.rejects(checkWithdrawProof(dan, { code: right }), /Too many wrong tries/);
    await assert.rejects(checkWithdrawProof(dan, { password: PASSWORD }), /Too many wrong tries/);
    await pool.query(`UPDATE withdraw_checks SET tries_since = NOW() - INTERVAL '16 minutes' WHERE user_id = $1`, [dan]);
    await checkWithdrawProof(dan, { code: right });

    up = false;
    await oneMinuteLater();
    assert.equal(await sendWithdrawCode(dan), false);
    up = true;
    assert.equal(await sendWithdrawCode(dan), true, "asking again at once is fine when nothing arrived");
  } finally {
    for (const key of Object.keys(settings)) process.env[key] = "";
    szp.close();
  }
});
