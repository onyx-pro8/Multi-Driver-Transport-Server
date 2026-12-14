import { closeTestDatabase, needsDatabase, openTestDatabase } from "../testing/testDatabase";
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { pool } from "../database";
import { openMarket, type Market } from "../testing/market";
import { deliverMessages, delivered, earn, onTheRoad, openForCards, waitOver } from "../testing/payments";
import { StripeStandIn } from "../testing/stripeStandIn";
import { payeeBalances } from "./ledger.service";
import { decideMoney, getOrderMoney } from "./moneyDecision.service";
import { liftHold, reportBuyerProblem } from "./orderHold.service";
import { getPaymentsOverview } from "./paymentsOverview.service";
import { hashPassword } from "./password.service";
import { runWeeklyPayouts, withdraw } from "./payout.service";
import { updatePaymentSettings } from "./paymentSettings.service";
import { buildStatement, getPersonMoney, matchPayouts } from "./personMoney.service";
import { cancelOrder } from "./productOrder.service";
import { sweepShares } from "./shares.service";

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
  await pool.query(`UPDATE payout_accounts SET status = 'closed'`);
  await runWeeklyPayouts();
  m = await openMarket();
  await openForCards(stripe, m);
  await updatePaymentSettings({ weekly_payouts: true, minimum_payout: 10, payout_weekday: "friday" });
  await pool.query(`UPDATE users SET hashed_password = $2 WHERE id = ANY($1::int[])`, [[m.seller, ...m.drivers, m.pitstop], await hashPassword(PASSWORD)]);
});

/** The one share of somebody who has only this job. */
const jobOf = async (userId: number) => {
  const { shares } = await getPersonMoney(userId);
  assert.equal(shares.length, 1);
  return shares[0];
};
const balancesOf = async (userId: number) => {
  const { balances: b } = await getPersonMoney(userId);
  const record = await payeeBalances(pool, userId, false);
  assert.equal(Math.round((b.pending + b.on_hold) * 100), record.pending_cents, "the page says the same as the money record");
  return [b.pending, b.on_hold, b.available, b.in_payout, b.returning, b.paid];
};
const shareIds = async (orderId: number) => (await getOrderMoney(orderId))!.shares.map((s) => s.id);
const take = (orderId: number, share_id: number, amount: number, reason: string) =>
  decideMoney(orderId, m.admin, { lines: [{ share_id, amount }], reason, release_rest: true });

test("money that came first goes out first", () => {
  const share = (id: number, cents: number) => ({ id, cents });
  assert.deepEqual([...matchPayouts([share(1, 500), share(2, 300), share(3, 200)], [share(91, 800)])], [[1, 91], [2, 91]]);
  // The second share is split: its last cent left with the second payout.
  assert.deepEqual([...matchPayouts([share(1, 500), share(2, 300), share(3, 200)], [share(91, 600), share(92, 250)])], [[1, 91], [2, 92]]);
  assert.deepEqual([...matchPayouts([share(1, 500), share(2, 0), share(3, 200)], [share(91, 100), share(92, 100), share(93, 500)])], [[1, 93], [3, 93]]);
  assert.deepEqual([...matchPayouts([share(1, 500)], [])], []);
  assert.deepEqual([...matchPayouts([], [share(91, 100)])], []);
});

test("a job from the payment to the bank", { skip: needsDatabase }, async () => {
  const [dan] = m.drivers;
  assert.deepEqual([(await getPersonMoney(dan)).shares, await balancesOf(dan)], [[], [0, 0, 0, 0, 0, 0]]);

  const { id } = await onTheRoad(stripe, m);
  const working = await jobOf(dan);
  assert.deepEqual([working.order_id, working.task_id, working.kind, working.gross, working.deductions, working.net], [id, `${id}-LEG1`, "transport", 18, 0, 18]);
  assert.deepEqual([working.status, working.available_at], ["working", null]);
  assert.match(working.note!, /when the next driver/);
  assert.deepEqual(await balancesOf(dan), [18, 0, 0, 0, 0, 0]);
  // The Pit-Stop may still earn up to this much, so it is no balance yet.
  const storage = await jobOf(m.pitstop);
  assert.deepEqual([storage.status, storage.up_to, storage.net, await balancesOf(m.pitstop)], ["working", true, 18, [0, 0, 0, 0, 0, 0]]);

  const { updateSegmentLegStatus } = await import("./segment_tracking.service");
  const route = await pool.query(`SELECT id FROM route_segment_costs WHERE transporter_id = $1 ORDER BY id DESC LIMIT 1`, [m.drivers[1]]);
  await updateSegmentLegStatus(Number(route.rows[0].id), "in_transit", { userId: m.drivers[1], role: "driver" });
  const waiting = await jobOf(dan);
  assert.deepEqual([waiting.status, waiting.note], ["waiting", null]);
  const hours = (new Date(waiting.available_at!).getTime() - Date.now()) / 3600_000;
  assert.ok(hours > 23.9 && hours <= 24);

  await reportBuyerProblem(id, m.buyer, "damaged", "Half of them are brown");
  const held = await jobOf(dan);
  assert.deepEqual([held.status, held.note], ["on_hold", "The buyer reported a problem. The System Admin decides and may contact you."]);
  assert.deepEqual(await balancesOf(dan), [0, 18, 0, 0, 0, 0]);
  const hold = await pool.query(`SELECT id FROM order_holds WHERE order_id = $1`, [id]);
  await liftHold(Number(hold.rows[0].id), m.admin, "The photos show good apples");

  await waitOver(id);
  assert.equal((await jobOf(dan)).note, "It is being released now.");
  await sweepShares();
  assert.deepEqual([(await jobOf(dan)).status, await balancesOf(dan)], ["available", [0, 0, 18, 0, 0, 0]]);

  stripe.settle();
  const payout = await withdraw(dan, { password: PASSWORD });
  const leaving = await jobOf(dan);
  assert.deepEqual([leaving.status, leaving.payout_id, await balancesOf(dan)], ["in_payout", payout.id, [0, 0, 0, 18, 0, 0]]);
  stripe.finishPayout(payout.reference!);
  await deliverMessages(stripe);
  assert.deepEqual([(await jobOf(dan)).status, await balancesOf(dan)], ["paid", [0, 0, 0, 0, 0, 18]]);
  // The bank sends it back: it can be withdrawn again.
  stripe.finishPayout(payout.reference!, "failed");
  await deliverMessages(stripe);
  const back = await getPersonMoney(dan);
  assert.deepEqual([back.shares[0].status, back.payouts[0].status, await balancesOf(dan)], ["available", "failed", [0, 0, 18, 0, 0, 0]]);
});

test("the next payout day and the rules come from the settings", { skip: needsDatabase }, async () => {
  const money = await getPersonMoney(m.seller, new Date("2026-12-11T13:00:00Z"));
  assert.deepEqual([money.mode, money.currency, money.next_payout_on], ["test", "CAD", "2026-12-11"]);
  assert.deepEqual(money.rules, {
    weekly_payouts: true, payout_weekday: "friday", payout_hour: 9, minimum_payout: 10,
    seller_hold_hours: 72, service_hold_hours: 24, storage_limit_hours: 12, report_days: 14,
  });
  await updatePaymentSettings({ weekly_payouts: false });
  assert.equal((await getPersonMoney(m.seller)).next_payout_on, null);
});

test("less money says why", { skip: needsDatabase }, async () => {
  const id = await delivered(stripe, m);
  const [goods, leg1] = await shareIds(id);
  await take(id, goods, 30.5, "Half of the apples were brown");
  await take(id, leg1, 18, "The box was left in the rain.");
  const part = await jobOf(m.seller);
  assert.deepEqual([part.gross, part.deductions, part.net, part.status], [80, 30.5, 49.5, "waiting"]);
  assert.equal(part.note, "The buyer got a part back: Half of the apples were brown.");
  const none = await jobOf(m.drivers[0]);
  assert.deepEqual([none.net, none.status, none.note], [0, "closed", "The buyer got it back: The box was left in the rain."]);
  const unused = await jobOf(m.pitstop);
  assert.deepEqual([unused.status, unused.net, unused.note], ["closed", 0, "The storage was not needed."]);

  // Taken from released money: gone from what can be withdrawn, also while Stripe has not given it back.
  await waitOver(id);
  await sweepShares();
  await take(id, goods, 9.5, "The boxes were too light");
  assert.deepEqual(await balancesOf(m.seller), [0, 0, 40, 0, 9.5, 0]);
  const less = await jobOf(m.seller);
  assert.deepEqual([less.status, less.net, less.note], ["available", 40, "The buyer got a part back: Half of the apples were brown; The boxes were too light."]);
});

test("a cancelled order waits for the System Admin, or is over", { skip: needsDatabase }, async () => {
  const { id } = await onTheRoad(stripe, m);
  await cancelOrder(id, { userId: m.admin, role: "admin" }, "The truck broke down and the goods are spoiled");
  const held = await jobOf(m.seller);
  assert.deepEqual([held.status, held.note], ["on_hold", "The order was cancelled on the way. The System Admin decides and may contact you."]);
  assert.deepEqual(await balancesOf(m.seller), [0, 80, 0, 0, 0, 0]);
  const [goods] = await shareIds(id);
  await take(id, goods, 80, "The goods were spoiled on the way");
  assert.equal((await jobOf(m.seller)).status, "closed");
  assert.equal((await jobOf(m.drivers[0])).note, "It is being released now.");
});

test("finished jobs of somebody who has not registered wait for that", { skip: needsDatabase }, async () => {
  const [dan] = m.drivers;
  await pool.query(`UPDATE payout_accounts SET status = 'incomplete' WHERE user_id = $1`, [dan]);
  const id = await delivered(stripe, m);
  await waitOver(id);
  await sweepShares();
  const money = await getPersonMoney(dan);
  assert.deepEqual([money.needs_registration, money.shares[0].status, money.shares[0].note], [true, "waiting", "Register for payouts to receive it."]);
  assert.equal((await getPersonMoney(m.drivers[1])).needs_registration, false);
});

test("the statement adds up, and no name in it can run as a formula", { skip: needsDatabase }, async () => {
  const first = await earn(stripe, m);
  const second = await earn(stripe, m);
  stripe.settle();
  const payout = await withdraw(m.seller, { password: PASSWORD });
  const third = await delivered(stripe, m);
  const [goods] = await shareIds(third);
  await take(third, goods, 5.25, `Two boxes were "light", the buyer says`);
  // Paid late in the evening of 11 December in Toronto, when it was the 12th in London already.
  const move = (order: number, at: string) => pool.query(`UPDATE earning_allocations SET created_at = $2 WHERE order_id = $1`, [order, at]);
  await move(first, "2026-12-01T05:00:00Z");
  await move(second, "2026-12-12T04:59:59Z");
  await move(third, "2026-12-12T05:00:00Z");
  await pool.query(`UPDATE payouts SET created_at = '2026-12-12T01:00:00Z' WHERE id = $1`, [payout.id]);
  await pool.query(`UPDATE earning_allocations SET label = '=HYPERLINK("http://bad.example")' WHERE order_id = $1 AND kind = 'goods'`, [second]);

  const file = await buildStatement(m.seller, { from: "2026-12-01", to: "2026-12-11" });
  assert.ok(file.startsWith("﻿Test mode: no real money\r\nDate,Order,Task,Type,Description,Status,Note,Payout,Payout reference,Gross (CAD),Deductions,Net\r\n"));
  const lines = file.trimEnd().split("\r\n").slice(2);
  assert.equal(lines.length, 3);
  assert.match(lines[0], new RegExp(`^2026-12-01,${first},${first}-GOODS,Goods,.*,On its way to the bank,,Payout ${payout.id},${payout.reference},80\\.00,0\\.00,80\\.00$`));
  assert.equal(lines[1], `2026-12-11,,,Payout,To ROYAL BANK OF CANADA ending in 6789,On its way to the bank,,Payout ${payout.id},${payout.reference},,,-160.00`);
  assert.match(lines[2], /^2026-12-11,/);
  assert.ok(lines[2].includes(`,"'=HYPERLINK(""http://bad.example"")",`));
  const sum = lines.reduce((total, line) => total + Number(line.split(",").pop()), 0);
  assert.equal(sum, 0);

  const later = (await buildStatement(m.seller, { from: "2026-12-12", to: "2026-12-12" })).trimEnd().split("\r\n").slice(2);
  assert.equal(later.length, 1);
  assert.ok(later[0].includes(`"The buyer got a part back: Two boxes were ""light"", the buyer says."`));
  assert.ok(later[0].endsWith(",80.00,-5.25,74.75"));
});

test("the overview: whose money Stripe holds, and what is MDTMS's own", { skip: needsDatabase }, async () => {
  const before = await getPaymentsOverview();
  await delivered(stripe, m);
  const road = await onTheRoad(stripe, m);
  await earn(stripe, m);
  const now = await getPaymentsOverview();
  const more = (pick: (o: typeof now) => number) => Math.round((pick(now) - pick(before)) * 100) / 100;
  // One order is delivered, one still has its storage open, and one is released.
  assert.deepEqual([more((o) => o.owed.people), more((o) => o.owed.storage), more((o) => o.owed.refunds)], [112 * 2, 18, 0]);
  assert.equal(more((o) => o.with_people.available), 112);
  assert.equal(more((o) => o.platform.income), 33.6);
  assert.equal(more((o) => o.platform.stripe_fees), Math.round((141.2 * 0.029 + 0.3) * 100) * 3 / 100);
  assert.equal(now.platform.result, Math.round((now.platform.income - now.platform.stripe_fees - now.platform.refunds_paid - now.platform.disputes_lost) * 100) / 100);
  assert.deepEqual([now.payments[1].order_id, now.payments[1].paid, now.payments[1].refunded, now.payments[1].waiting, now.payments[1].buyer], [road.id, 141.2, 0, 130, "Ben Buyer"]);

  // Everything has settled: what is not owed to anybody may go to MDTMS's own bank.
  assert.equal(now.missing, 0);
  stripe.settle();
  const settled = await getPaymentsOverview();
  assert.equal(settled.free, Math.round((settled.stripe!.available - settled.owed.total) * 100) / 100);
  assert.ok(settled.free! > 0);
  // Somebody sent too much to the bank.
  stripe.platform.available -= Math.round((settled.free! + 12.34) * 100);
  const short = await getPaymentsOverview();
  assert.deepEqual([short.free, short.missing], [0, 12.34]);
  stripe.platform.available += Math.round((settled.free! + 12.34) * 100);

  stripe.failNext(/GET \/v1\/balance$/);
  const alone = await getPaymentsOverview();
  assert.deepEqual([alone.stripe, alone.free, alone.missing, alone.owed], [null, null, 0, settled.owed]);
});

test("the overview lists what needs a look, until it is done", { skip: needsDatabase }, async () => {
  await pool.query(`UPDATE order_holds SET lifted_at = NOW() WHERE lifted_at IS NULL`);
  const titles = async () => (await getPaymentsOverview()).attention.map((a) => a.title);
  const known = new Set(await titles());
  const fresh = async () => (await titles()).filter((t) => !known.has(t));
  assert.deepEqual(await fresh(), []);

  const disputed = await delivered(stripe, m);
  const charge = await pool.query(`SELECT charge_id FROM card_payments WHERE order_id = $1`, [disputed]);
  const dispute = stripe.openDispute(String(charge.rows[0].charge_id));
  const { id: cancelled } = await onTheRoad(stripe, m);
  await cancelOrder(cancelled, { userId: m.admin, role: "admin" }, "The truck broke down and the goods are spoiled");
  const reported = await delivered(stripe, m);
  await reportBuyerProblem(reported, m.buyer, "missing", "One box is not there");
  await deliverMessages(stripe);
  assert.deepEqual(await fresh(), [
    `The buyer's bank disputes order #${disputed}`, `Order #${cancelled} was cancelled on the way`, `Money of order #${reported} is on hold`,
  ]);
  const during = await getPaymentsOverview();
  const [first] = during.attention.filter((a) => a.title.includes(`#${disputed}`));
  assert.match(first.text, /^CA\$141\.20: .+ Answer on Stripe's website before .+\.$/);
  assert.equal(first.link, `/orders/${disputed}`);
  // The bank has taken the money for now, so Stripe holds less than the people are owed.
  assert.ok(during.owed.total > during.stripe!.available + during.stripe!.pending);
  assert.deepEqual([during.platform.disputes_open, during.missing], [141.2, 0]);

  stripe.closeDispute(dispute, "won");
  await deliverMessages(stripe);
  await decideMoney(cancelled, m.admin, { lines: [], reason: "The buyer was not at home", release_rest: true });
  await decideMoney(reported, m.admin, { lines: [], reason: "The box was behind the door", release_rest: true });
  assert.deepEqual(await fresh(), []);

  // Somebody who lost their registration has been waiting for more than a week.
  await pool.query(`UPDATE payout_accounts SET status = 'restricted' WHERE user_id = $1`, [m.drivers[1]]);
  await pool.query(`UPDATE earning_allocations SET eligible_at = NOW() - INTERVAL '8 days' WHERE payee_user_id = $1`, [m.drivers[1]]);
  const [waiting] = (await getPaymentsOverview()).attention.filter((a) => a.title === "Eve Driver cannot be paid" && a.text.startsWith("CA$42.00 waits"));
  assert.equal(waiting.link, "/admin/payments?tab=people");
});

test("the overview lists money that is stuck at Stripe", { skip: needsDatabase }, async () => {
  const known = new Set((await getPaymentsOverview()).attention.map((a) => a.title));
  const id = await delivered(stripe, m);
  await pool.query(`UPDATE earning_allocations SET failures = 3, error = 'The account is gone' WHERE order_id = $1 AND kind = 'goods'`, [id]);
  const { id: late } = await onTheRoad(stripe, m);
  const { markDelivered } = await import("./order_status.service");
  await pool.query(`UPDATE pitstop_bookings SET status = 'stored' WHERE route_id = (SELECT route_id FROM card_payments WHERE order_id = $1)`, [late]);
  await markDelivered(late, m.admin);
  await pool.query(`UPDATE orders SET received_at = NOW() - INTERVAL '2 days' WHERE id = $1`, [late]);
  await pool.query(
    `INSERT INTO stripe_events (id, type, livemode, happened_at, status, attempts, error) VALUES ('evt_stuck', 'payout.paid', FALSE, NOW(), 'failed', 12, 'Nobody knows why')`
  );
  const items = (await getPaymentsOverview()).attention.filter((a) => !known.has(a.title));
  assert.deepEqual(items.map((a) => a.title), [
    `Money of order #${late} is on hold`, `Money of order #${id} cannot be released`, `The storage of order #${late} is still open`,
    "1 message from Stripe could not be handled",
  ]);
  assert.match(items[0].text, /this driver never marked the goods as with them/);
  assert.match(items[1].text, /: The account is gone$/);
  assert.match(items[3].text, /Nobody knows why$/);
});
