import { closeTestDatabase, needsDatabase, openTestDatabase } from "../testing/testDatabase";
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { pool } from "../database";
import { openMarket, type Market } from "../testing/market";
import { assertBooksMatch, deliverMessages, delivered, earn, onTheRoad, openForCards, orderBooks, waitOver } from "../testing/payments";
import { noticesOf } from "../testing/people";
import { StripeStandIn } from "../testing/stripeStandIn";
import { updateSegmentLegStatus } from "./segment_tracking.service";
import { getCardPaymentView } from "./cardPayment.service";
import { sweepDisputes } from "./dispute.service";
import { payeeBalances } from "./ledger.service";
import { decideMoney, getOrderMoney, letThemKeep, paidOtherwise, sweepDeductions, type OrderMoney } from "./moneyDecision.service";
import { liftHold, reportBuyerProblem } from "./orderHold.service";
import { runWeeklyPayouts, withdraw } from "./payout.service";
import { hashPassword } from "./password.service";
import { cancelOrder } from "./productOrder.service";
import { sweepRefunds } from "./refund.service";
import { releaseShare, sweepShares } from "./shares.service";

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
  await pool.query(`UPDATE users SET hashed_password = $2 WHERE id = ANY($1::int[])`, [[m.seller, ...m.drivers, m.pitstop], await hashPassword(PASSWORD)]);
});

const adminCtx = () => ({ userId: m.admin, role: "admin" as const });
const look = async (orderId: number): Promise<OrderMoney> => (await getOrderMoney(orderId))!;
/** Goods, first leg, second leg, storage. */
const ids = async (orderId: number) => (await look(orderId)).shares.map((s) => s.id);
const statuses = async (orderId: number) => (await look(orderId)).shares.map((s) => s.status);
const chargeOf = async (orderId: number) => String((await pool.query(`SELECT charge_id FROM card_payments WHERE order_id = $1 AND status = 'paid'`, [orderId])).rows[0].charge_id);
const available = async (userId: number) => (await payeeBalances(pool, userId, false)).available_cents;
const refundsOf = async (orderId: number) =>
  (await pool.query(`SELECT kind, amount_cents, status FROM refunds WHERE order_id = $1 ORDER BY id`, [orderId])).rows.map((r) => [r.kind, r.amount_cents, r.status]);
const someHoursLater = () => Promise.all([pool.query(`UPDATE deductions SET try_at = NOW()`), pool.query(`UPDATE refunds SET try_at = NOW()`)]);
const decide = (orderId: number, lines: [number | null, number][], reason = "Half of the apples were brown", release_rest = true) =>
  decideMoney(orderId, m.admin, { lines: lines.map(([share_id, amount]) => ({ share_id, amount })), reason, release_rest });

test("the admin sees each share, and can let everything go on", { skip: needsDatabase }, async () => {
  const id = await delivered(stripe, m);
  await reportBuyerProblem(id, m.buyer, "damaged", "Half of them are brown");
  const before = await look(id);
  assert.deepEqual([before.target, before.waiting_for, before.blocked, before.paid], ["buyer", "hold", null, 141.2]);
  assert.deepEqual(before.shares.map((s) => [s.kind, s.paid, s.left, s.most, s.status, s.suggested]), [
    ["goods", 80, 80, 80, "ready", 0], ["transport", 18, 18, 18, "ready", 0], ["transport", 14, 14, 14, "ready", 0], ["storage", 18, 0, 0, "closed", 0],
  ]);
  await decide(id, [], "The photos show good apples");
  assert.deepEqual([(await look(id)).waiting_for, await refundsOf(id)], [null, [["storage", 1800, "done"]]]);
});

test("who pays what the buyer gets back", { skip: needsDatabase }, async () => {
  const id = await delivered(stripe, m);
  await reportBuyerProblem(id, m.buyer, "damaged", "Half of them are brown");
  const [goods, leg1] = await ids(id);
  await assert.rejects(decide(id, [[goods, 80.01]]), /only CA\$80\.00 is left/);
  await assert.rejects(decide(id, [[goods, 10], [goods, 10]]), /Check the amounts/);
  await assert.rejects(decide(id, [[999_999, 10]]), /does not belong/);
  await assert.rejects(decide(id, [[null, 500]]), /its fee cannot give back more/);
  await assert.rejects(decide(id, [[goods, 10]], "no"), /Say in a few words why/);
  await assert.rejects(decideMoney(id, m.admin, { lines: [], reason: "Nothing to do", release_rest: false }), /Type at least one amount/);

  await decide(id, [[goods, 30.5], [null, 2], [leg1, 0]]);
  assert.deepEqual(await refundsOf(id), [["storage", 1800, "done"], ["decision", 3250, "done"]]);
  const after = await look(id);
  assert.deepEqual(after.shares.map((s) => [s.given_back, s.left, s.status]), [[30.5, 49.5, "ready"], [0, 18, "ready"], [0, 14, "ready"], [18, 0, "closed"]]);
  assert.deepEqual([after.waiting_for, after.refunded, after.taken.map((t) => [t.person, t.source, t.amount, t.status])], [
    null, 50.5, [["Sally Seller", "share", 30.5, "done"], [null, "platform", 2, "done"]],
  ]);
  assert.ok((await noticesOf(m.seller)).includes(`You get CA$30.50 less for order #${id}`));
  assert.ok((await noticesOf(m.buyer)).includes(`Your report about order #${id} is closed`));
  assert.ok((await noticesOf(m.buyer)).includes("CA$32.50 is on its way back to your card"));
  assert.ok((await noticesOf(m.drivers[0])).includes(`Money of order #${id} is no longer on hold`));
  await waitOver(id);
  await sweepShares();
  assert.equal(await available(m.seller), 4950);
  await deliverMessages(stripe);
  await assertBooksMatch(stripe);
  const log = await pool.query(`SELECT summary FROM admin_audit_log WHERE target_id = $1 AND action = 'money.decision'`, [id]);
  assert.match(log.rows[0].summary, /CA\$32\.50 back to the buyer\. Half of the apples were brown/);
});

test("the share of somebody who is not registered waits, and the admin sees why", { skip: needsDatabase }, async () => {
  const id = await delivered(stripe, m);
  await pool.query(`UPDATE payout_accounts SET status = 'restricted' WHERE user_id = $1`, [m.drivers[0]]);
  assert.deepEqual((await look(id)).shares.map((s) => s.payee.registered), [true, false, true, true]);
  await waitOver(id);
  await sweepShares();
  assert.deepEqual(await statuses(id), ["released", "ready", "released", "closed"]);
});

test("a whole share can go back to the buyer", { skip: needsDatabase }, async () => {
  const id = await delivered(stripe, m);
  const [goods] = await ids(id);
  await decide(id, [[goods, 80]], "Nothing in the box was usable", false);
  assert.deepEqual((await statuses(id))[0], "closed");
  await waitOver(id);
  await sweepShares();
  assert.deepEqual(await statuses(id), ["closed", "released", "released", "closed"]);
  assert.equal(await available(m.seller), 0);
  await deliverMessages(stripe);
  await assertBooksMatch(stripe);
});

test("released money comes back from the person's Stripe account as soon as it has settled", { skip: needsDatabase }, async () => {
  const id = await earn(stripe, m);
  const [goods] = await ids(id);
  assert.deepEqual((await look(id)).shares.map((s) => s.can_take_back), [80, 18, 14, 0]);
  await decide(id, [[goods, 25]]);
  // The buyer has the money at once, and the seller cannot withdraw it any more.
  assert.deepEqual((await refundsOf(id))[1], ["decision", 2500, "done"]);
  assert.equal(await available(m.seller), 5500);
  const waiting = (await look(id)).taken[0];
  assert.deepEqual([waiting.source, waiting.status], ["transfer", "taking"]);
  assert.match(waiting.problem!, /available money/);
  assert.equal((await look(id)).platform.lost, 0, "MDTMS paid first, but it is coming back");
  assert.equal((await orderBooks(id)).refund_losses, 2500);

  await sweepDeductions();
  assert.equal((await look(id)).taken[0].status, "taking", "not asked again at once");
  for (let i = 0; i < 2; i += 1) {
    await someHoursLater();
    await sweepDeductions();
  }
  assert.ok((await noticesOf(m.admin)).includes(`Order #${id}: CA$25.00 is not back yet`));
  stripe.settle();
  await someHoursLater();
  await sweepDeductions();
  assert.deepEqual((await look(id)).taken.map((t) => [t.status, t.problem]), [["done", null]]);
  const books = await orderBooks(id);
  assert.deepEqual([books.refund_losses, books.payee_returning], [undefined, undefined]);
  await deliverMessages(stripe);
  await assertBooksMatch(stripe);

  // Lost answers: Stripe did it once, and it counts once.
  stripe.failNext(/POST \/v1\/transfers\/.*\/reversals$/, { after: true });
  await decide(id, [[goods, 5]], "Five more dollars for the rest");
  assert.equal((await look(id)).taken[1].status, "taking");
  await assert.rejects(letThemKeep((await look(id)).taken[1].id, m.admin), /taken back right now/);
  await someHoursLater();
  await sweepDeductions();
  assert.equal((await look(id)).taken[1].status, "done");
  stripe.failNext(/POST \/v1\/transfers\/.*\/reversals$/);
  await decide(id, [[goods, 5]], "Five more dollars for the rest");
  await someHoursLater();
  await sweepDeductions();
  assert.equal((await look(id)).taken[2].status, "done");
  assert.equal(await available(m.seller), 4500);
  await deliverMessages(stripe);
  await assertBooksMatch(stripe);
});

test("money at the person's bank stays there, and MDTMS pays", { skip: needsDatabase }, async () => {
  const id = await earn(stripe, m);
  stripe.settle();
  await withdraw(m.seller, { password: PASSWORD });
  const [goods, leg1] = await ids(id);
  assert.deepEqual((await look(id)).shares.map((s) => s.can_take_back), [0, 18, 14, 0]);
  await decide(id, [[goods, 30], [leg1, 4]]);
  const after = await look(id);
  assert.deepEqual(after.taken.map((t) => [t.person, t.source, t.amount, t.status]), [
    ["Sally Seller", "platform", 30, "done"], ["Dan Driver", "transfer", 4, "done"],
  ]);
  assert.equal(after.platform.lost, 30);
  // The seller keeps it all, but the buyer cannot get the same money back twice.
  assert.deepEqual([after.shares[0].left, after.shares[0].most, after.shares[0].given_back], [80, 50, 30]);
  assert.ok(!(await noticesOf(m.seller)).some((t) => /less for order/.test(t)));
  await assert.rejects(decide(id, [[goods, 51]]), /only CA\$50\.00 is left/);
  await deliverMessages(stripe);
  await assertBooksMatch(stripe);
});

test("the System Admin lets the person keep what Stripe does not give back", { skip: needsDatabase }, async () => {
  const id = await earn(stripe, m);
  const [goods] = await ids(id);
  await decide(id, [[goods, 25]]);
  const [{ id: deduction }] = (await look(id)).taken;
  await letThemKeep(deduction, m.admin);
  await assert.rejects(letThemKeep(deduction, m.admin), /finished already/);
  assert.equal(await available(m.seller), 8000);
  const after = await look(id);
  assert.deepEqual([after.shares[0].left, after.shares[0].most, after.platform.lost, after.taken[0].status], [80, 55, 25, "given_up"]);
  assert.ok((await noticesOf(m.seller)).includes(`You keep CA$25.00 for order #${id}`));
  stripe.settle();
  await someHoursLater();
  await sweepDeductions();
  assert.equal(await available(m.seller), 8000);
  await deliverMessages(stripe);
  await assertBooksMatch(stripe);
});

test("cancelled after the goods had left: the admin decides who is still paid", { skip: needsDatabase }, async () => {
  const { id, segments } = await onTheRoad(stripe, m);
  await updateSegmentLegStatus(segments[1], "in_transit", { userId: m.drivers[1], role: "driver" });
  await cancelOrder(id, adminCtx(), "The truck broke down and the goods are spoiled");
  const before = await look(id);
  assert.equal(before.waiting_for, "cancelled");
  // Earned so far: the first driver's leg. The storage was not needed and goes back by itself.
  assert.deepEqual(before.shares.map((s) => [s.status, s.suggested]), [["working", 80], ["ready", 0], ["working", 14], ["closed", 0]]);
  assert.equal(before.platform.suggested, before.platform.fee);
  // The unused storage goes back together with what is decided.
  assert.deepEqual([before.shares[3].given_back, before.unused], [18, 18]);
  const form: [number | null, number][] = [...before.shares.map((s) => [s.id, s.suggested] as [number, number]), [null, before.platform.suggested]];
  await decide(id, form, "The goods were spoiled on the way", false);
  assert.deepEqual(await refundsOf(id), [["decision", 14120 - 1800, "done"]]);
  await sweepShares();
  assert.deepEqual(await statuses(id), ["closed", "released", "closed", "closed"]);
  assert.equal((await look(id)).waiting_for, null);
  const books = await orderBooks(id);
  assert.deepEqual([books.payee_pending, books.storage_held, books.platform_revenue], [undefined, undefined, undefined]);
  await deliverMessages(stripe);
  await assertBooksMatch(stripe);
});

test("cancelled on the way, and nobody gives anything back", { skip: needsDatabase }, async () => {
  const { id } = await onTheRoad(stripe, m);
  await cancelOrder(id, adminCtx(), "The buyer is not reachable for days");
  await decide(id, [], "The buyer never opened the door");
  await sweepShares();
  assert.deepEqual(await statuses(id), ["released", "released", "released", "released"], "the storage counts as used when it is not given back");
  assert.deepEqual(await refundsOf(id), []);
  assert.equal(await available(m.pitstop), 1800);
  await deliverMessages(stripe);
  await assertBooksMatch(stripe);
});

test("money on its way to a person cannot be decided about at that moment", { skip: needsDatabase }, async () => {
  const id = await delivered(stripe, m);
  await waitOver(id);
  const [goods] = await ids(id);
  stripe.failNext(/POST \/v1\/transfers$/);
  await assert.rejects(releaseShare(goods));
  await assert.rejects(decide(id, [[goods, 10]]), /being released right now/);
});

test("the bank decides for MDTMS: the money waited and goes on", { skip: needsDatabase }, async () => {
  const id = await delivered(stripe, m);
  const [goods] = await ids(id);
  const dispute = stripe.openDispute(await chargeOf(id));
  await deliverMessages(stripe);
  assert.ok((await noticesOf(m.admin)).includes(`The buyer's bank disputes order #${id}`));
  assert.ok((await noticesOf(m.drivers[0])).includes(`Money of order #${id} is on hold`));
  await waitOver(id);
  await sweepShares();
  const open = await look(id);
  assert.deepEqual([open.shares.map((s) => s.status), open.disputes[0].outcome, open.disputes[0].amount], [["ready", "ready", "ready", "closed"], null, 141.2]);
  await assert.rejects(decide(id, [[goods, 10]]), /bank is looking into this payment/);
  await assert.rejects(liftHold(open.holds[0].id, m.admin, "I believe the buyer"), /bank has not answered yet/);
  assert.match((await getCardPaymentView(id, "buyer"))!.report_blocked!, /Your bank is looking/);
  assert.deepEqual(await refundsOf(await delivered(stripe, m)), [["storage", 1800, "done"]], "other orders go on as usual");
  const books = await orderBooks(id);
  assert.equal(books.disputes_open, 14120);
  await assertBooksMatch(stripe);

  stripe.closeDispute(dispute, "won");
  await deliverMessages(stripe);
  await sweepShares();
  assert.deepEqual(await statuses(id), ["released", "released", "released", "closed"]);
  assert.ok((await noticesOf(m.admin)).includes(`Order #${id}: the bank decided for MDTMS`));
  assert.equal((await orderBooks(id)).disputes_open, undefined);
  await assertBooksMatch(stripe);
});

test("the bank decides for the buyer: shares can cover the loss, up to what was lost", { skip: needsDatabase }, async () => {
  // Disputed while the goods are on the way: the unused storage cannot be given back any more.
  const { id, segments } = await onTheRoad(stripe, m);
  const dispute = stripe.openDispute(await chargeOf(id));
  await deliverMessages(stripe);
  await updateSegmentLegStatus(segments[1], "in_transit", { userId: m.drivers[1], role: "driver" });
  const { markDelivered } = await import("./order_status.service");
  await markDelivered(id, m.admin);
  assert.deepEqual(await refundsOf(id), [["storage", 1800, "ready"]]);
  await someHoursLater();
  await sweepRefunds();
  assert.deepEqual(await refundsOf(id), [["storage", 1800, "ready"]], "waits for the bank");

  // Its end is found by looking, when Stripe's message does not come.
  stripe.closeDispute(dispute, "lost");
  stripe.takeMessages();
  await pool.query(`UPDATE payment_disputes SET checked_at = NOW() - INTERVAL '25 hours'`);
  await sweepDisputes();
  assert.ok((await noticesOf(m.admin)).includes(`Order #${id}: the bank decided for the buyer`));
  await sweepRefunds();
  assert.deepEqual(await refundsOf(id), [["storage", 1800, "failed"]]);
  const lost = await look(id);
  assert.deepEqual([lost.target, lost.limit, lost.waiting_for, lost.platform.lost], ["loss", 123.2, "dispute", 123.2]);
  await assertBooksMatch(stripe);

  const [goods, , leg2] = await ids(id);
  await assert.rejects(decide(id, [[null, 1]]), /cannot cover its own loss/);
  await decide(id, [[goods, 80]], "The seller packed the wrong goods");
  const after = await look(id);
  assert.deepEqual([after.platform.lost, after.waiting_for, after.shares[0].status], [43.2, null, "closed"]);
  await waitOver(id);
  await sweepShares();
  assert.deepEqual(await statuses(id), ["closed", "released", "released", "closed"]);
  // A released share can cover it too, as long as the money is there.
  stripe.settle();
  await decide(id, [[leg2, 14]], "The driver gave it to a neighbour");
  assert.deepEqual([(await look(id)).platform.lost, (await look(id)).taken.map((t) => [t.source, t.status])], [29.2, [["share", "done"], ["transfer", "done"]]]);
  assert.match((await getCardPaymentView(id, "buyer"))!.report_blocked!, /given you this payment back/);
  await assertBooksMatch(stripe);
});

test("a dispute about somebody else's payment is left alone", { skip: needsDatabase }, async () => {
  stripe.disputes.set("du_other", { id: "du_other", object: "dispute", charge: "ch_other", amount: 100, status: "needs_response", reason: "general", balance_transactions: [] });
  stripe.emit("charge.dispute.created", stripe.disputes.get("du_other")!);
  await deliverMessages(stripe);
  assert.equal((await pool.query(`SELECT 1 FROM payment_disputes WHERE stripe_dispute_id = 'du_other'`)).rowCount, 0);
});

test("a refund made on Stripe's website is written down and stops the rest", { skip: needsDatabase }, async () => {
  const id = await delivered(stripe, m);
  await waitOver(id);
  stripe.refundByHand(await chargeOf(id), 4000);
  await deliverMessages(stripe);
  await deliverMessages(stripe);
  assert.deepEqual(await refundsOf(id), [["storage", 1800, "done"], ["decision", 4000, "done"]]);
  assert.ok((await noticesOf(m.admin)).includes(`Order #${id} was refunded on Stripe's website`));
  await sweepShares();
  assert.deepEqual(await statuses(id), ["ready", "ready", "ready", "closed"]);
  const part = await look(id);
  assert.deepEqual([part.target, part.limit, part.platform.lost, part.waiting_for], ["buyer", 83.2, 40, "hold"]);
  // Then the rest as well: now the shares can only cover what MDTMS lost.
  stripe.refundByHand(await chargeOf(id), 8320);
  await deliverMessages(stripe);
  const whole = await look(id);
  assert.deepEqual([whole.target, whole.limit, whole.refunded], ["loss", 123.2, 141.2]);
  assert.equal((await pool.query(`SELECT payment_status FROM orders WHERE id = $1`, [id])).rows[0].payment_status, "refunded");
  const [goods, leg1, leg2] = await ids(id);
  await decide(id, [[goods, 80], [leg1, 18], [leg2, 14]], "Nobody delivered anything");
  assert.deepEqual(await statuses(id), ["closed", "closed", "closed", "closed"]);
  assert.equal((await look(id)).platform.lost, 11.2, "the platform's own fee");
  await assertBooksMatch(stripe);
});

test("a refund the buyer's bank sends back is paid another way, once", { skip: needsDatabase }, async () => {
  const id = await delivered(stripe, m);
  const [goods] = await ids(id);
  await decide(id, [[goods, 10]]);
  const sent = await pool.query(`SELECT id, stripe_refund_id FROM refunds WHERE order_id = $1 AND kind = 'decision'`, [id]);
  const refund = Number(sent.rows[0].id);
  await assert.rejects(paidOtherwise(refund, m.admin, "By e-transfer"), /does not wait/);
  stripe.finishRefund(String(sent.rows[0].stripe_refund_id), "failed");
  await deliverMessages(stripe);
  const before = await look(id);
  assert.deepEqual(before.refunds.map((r) => [r.amount, r.status, r.note != null]), [[18, "done", false], [10, "failed", true]]);
  assert.ok((await noticesOf(m.buyer)).includes("Your bank did not take CA$10.00 back"));
  // Still owed to the buyer, so the same money is not taken from anybody a second time.
  assert.deepEqual([before.limit, before.refunded, (await orderBooks(id)).refunds_payable], [113.2, 18, -1000]);

  await paidOtherwise(refund, m.admin, "By e-transfer on Monday");
  await assert.rejects(paidOtherwise(refund, m.admin, "By e-transfer on Monday"), /does not wait/);
  stripe.emit("refund.failed", stripe.refunds.get(String(sent.rows[0].stripe_refund_id))!);
  await deliverMessages(stripe);
  const after = await look(id);
  assert.deepEqual([after.limit, after.refunded, after.refunds[1].status, after.refunds[1].note], [113.2, 28, "done", "Paid another way: By e-transfer on Monday"]);
  const books = await orderBooks(id);
  assert.deepEqual([books.refunds_payable, books.paid_outside], [undefined, -1000]);
  assert.ok((await noticesOf(m.buyer)).includes("CA$10.00 was paid to you another way"));
  await assertBooksMatch(stripe);
});

test("Stripe's message about a refund can be faster than its answer", { skip: needsDatabase }, async () => {
  const id = await delivered(stripe, m);
  const [goods] = await ids(id);
  stripe.failNext(/POST \/v1\/refunds$/, { after: true });
  await decide(id, [[goods, 10]]);
  assert.deepEqual((await refundsOf(id))[1], ["decision", 1000, "sending"]);
  await deliverMessages(stripe);
  assert.deepEqual(await refundsOf(id), [["storage", 1800, "done"], ["decision", 1000, "done"]]);
  await assertBooksMatch(stripe);
});
