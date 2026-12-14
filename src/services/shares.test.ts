import { closeTestDatabase, needsDatabase, openTestDatabase } from "../testing/testDatabase";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { pool } from "../database";
import { addListing, arrangeDelivery, buyerOf, driverCtx, openMarket, placeOrder, sellerOf, type Market } from "../testing/market";
import { assertBooksMatch, deliverMessages, openForCards, orderBooks, payByCard, register } from "../testing/payments";
import { noticesOf } from "../testing/people";
import { StripeStandIn } from "../testing/stripeStandIn";
import { getCardPaymentView } from "./cardPayment.service";
import { payeeBalances } from "./ledger.service";
import { markDelivered, updateOrderStatus } from "./order_status.service";
import { addAdminHold, liftHold, listHolds, reportBuyerProblem } from "./orderHold.service";
import { cancelOrder } from "./productOrder.service";
import { checkIn, dropOff, listOrderBookings, release, reportProblem, resolveProblem } from "./pitstopBooking.service";
import { updateSegmentLegStatus } from "./segment_tracking.service";
import { legResult, releaseShare, settleOrder, storageResult, sweepShares, type LegState } from "./shares.service";

const stripe = new StripeStandIn();
let m: Market;
const adminCtx = () => ({ userId: m.admin, role: "admin" as const });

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
  m = await openMarket();
  await openForCards(stripe, m);
});

const shares = async (orderId: number) => (await pool.query(`SELECT * FROM earning_allocations WHERE order_id = $1 ORDER BY id`, [orderId])).rows;
const states = async (orderId: number) => (await shares(orderId)).map((s) => s.status);
/** The waiting time of every share of this order is over. */
const waitOver = (orderId: number) => pool.query(`UPDATE earning_allocations SET eligible_at = NOW(), try_at = NULL WHERE order_id = $1 AND status IN ('ready', 'releasing')`, [orderId]);
const accountOf = async (userId: number) =>
  stripe.accounts.get((await pool.query(`SELECT stripe_account_id FROM payout_accounts WHERE user_id = $1`, [userId])).rows[0].stripe_account_id)!;

/** Paid by card, packed, and with the first driver. Shares: goods, leg 1, leg 2, storage. */
async function onTheRoad(): Promise<{ id: number; segments: number[] }> {
  const { id } = await placeOrder(m, await addListing(m));
  const { segments } = await arrangeDelivery(m, id);
  await payByCard(stripe, id, m.buyer);
  await updateOrderStatus(id, "PICKUP_AVAILABLE", sellerOf(m));
  await updateSegmentLegStatus(segments[0], "picked_up", driverCtx(m.drivers[0]));
  return { id, segments };
}
async function delivered(): Promise<number> {
  const { id, segments } = await onTheRoad();
  await updateSegmentLegStatus(segments[1], "in_transit", driverCtx(m.drivers[1]));
  await updateOrderStatus(id, "DELIVERED", buyerOf(m));
  return id;
}

test("a leg counts as done when somebody else proves it", () => {
  const legs = (...started: boolean[]): LegState[] => started.map((s, i) => ({ segment_index: i, driver_id: 10 + i, started: s }));
  const stored = (status: string) => [{ id: 1, handover_index: 0, status, fee_cents: 0 }];
  assert.equal(legResult(0, legs(true, false), [], false), "open", "the driver's own tap is not enough");
  assert.equal(legResult(0, legs(true, true), [], false), "done", "the next driver took the package");
  assert.equal(legResult(0, legs(true, false), stored("dropped_off"), false), "open", "left there, not checked in yet");
  assert.equal(legResult(0, legs(true, false), stored("stored"), false), "done", "the Pit-Stop checked it in");
  assert.equal(legResult(1, legs(true, true), [], false), "open", "the last leg ends with the buyer");
  assert.equal(legResult(1, legs(true, true), [], true), "done");
  assert.equal(legResult(2, legs(true, true, false), [], true), "never_started");
  assert.equal(legResult(5, [], [], true), "never_started", "without a trace the System Admin looks");
  // The same driver does the first two of three legs.
  const same: LegState[] = [{ segment_index: 0, driver_id: 1, started: true }, { segment_index: 1, driver_id: 1, started: true }, { segment_index: 2, driver_id: 2, started: false }];
  assert.equal(legResult(0, same, [], false), "open");
  const atSecond = [{ id: 1, handover_index: 1, status: "stored", fee_cents: 0 }];
  assert.deepEqual([legResult(0, same, atSecond, false), legResult(1, same, atSecond, false)], ["done", "done"]);
});

test("a Pit-Stop earns what was used, never more than was paid for", () => {
  const b = (status: string, fee_cents = 0) => ({ id: 1, handover_index: 0, status, fee_cents });
  assert.equal(storageResult(1800, b("released", 450), false), 450);
  assert.equal(storageResult(1800, b("released", 9900), false), 1800);
  assert.equal(storageResult(1800, b("not_needed"), false), 0);
  assert.equal(storageResult(1800, b("cancelled"), false), 0);
  assert.equal(storageResult(1800, b("reserved"), false), null);
  assert.equal(storageResult(1800, b("reserved"), true), 0);
  assert.equal(storageResult(1800, b("stored"), true), null, "still there: the provider has to close it");
  assert.equal(storageResult(1800, undefined, true), 0);
});

test("handed over directly: each driver is paid on their own, the seller later, unused storage goes back", { skip: needsDatabase }, async () => {
  const { id, segments } = await onTheRoad();
  assert.deepEqual(await states(id), ["waiting", "waiting", "waiting", "waiting"]);
  await updateSegmentLegStatus(segments[1], "in_transit", driverCtx(m.drivers[1]));
  // Not needed: cancelled at once, but the buyer gets one refund at the end.
  assert.deepEqual(await states(id), ["waiting", "ready", "waiting", "cancelled"]);
  const [goods, leg1, , storage] = await shares(id);
  assert.equal(Math.round((leg1.eligible_at - leg1.milestone_at) / 3600_000), 24);
  assert.equal(storage.unused_cents, storage.amount_cents);

  await sweepShares();
  assert.deepEqual(await states(id), ["waiting", "ready", "waiting", "cancelled"], "not before the waiting time is over");
  await waitOver(id);
  await sweepShares();
  assert.deepEqual(await states(id), ["waiting", "released", "waiting", "cancelled"]);
  const net = leg1.amount_cents;
  assert.deepEqual(await payeeBalances(pool, m.drivers[0], false), { pending_cents: 0, available_cents: net, in_payout_cents: 0 });
  assert.equal((await accountOf(m.drivers[0])).pending, net);
  assert.ok((await noticesOf(m.drivers[0])).some((t) => new RegExp(`^CA\\$.* from order #${id} is available$`).test(t)));

  await updateOrderStatus(id, "DELIVERED", buyerOf(m));
  assert.deepEqual(await states(id), ["ready", "released", "ready", "cancelled"]);
  assert.equal(Math.round(((await shares(id))[0].eligible_at - Date.now()) / 3600_000), 72, "the seller waits longer");
  const back = await pool.query(`SELECT kind, status, amount_cents FROM refunds WHERE order_id = $1`, [id]);
  assert.deepEqual(back.rows, [{ kind: "storage", status: "done", amount_cents: storage.amount_cents }]);
  assert.equal((await getCardPaymentView(id, "buyer"))!.state, "paid", "a part that goes back does not make the order refunded");

  await waitOver(id);
  await sweepShares();
  assert.deepEqual(await states(id), ["released", "released", "released", "cancelled"]);
  const books = await orderBooks(id);
  assert.deepEqual([books.storage_held, books.payee_pending, books.refunds_payable], [undefined, undefined, undefined]);
  const [, , leg2] = await shares(id);
  assert.equal(books.connected_balance, goods.amount_cents + leg1.amount_cents + leg2.amount_cents);
  assert.equal(books.connected_balance + books.payee_available, 0);
  // Again and again: nothing more happens.
  await settleOrder(id);
  await waitOver(id);
  await sweepShares();
  assert.deepEqual(await orderBooks(id), books);
  await deliverMessages(stripe);
  await assertBooksMatch(stripe);
});

test("through the Pit-Stop: the driver is paid at check-in and the provider for the hours used", { skip: needsDatabase }, async () => {
  const { id } = await onTheRoad();
  const [booking] = await listOrderBookings(id, adminCtx());
  await dropOff(booking.id, m.drivers[0], { condition: "good" });
  assert.equal((await states(id))[1], "waiting");
  const pia = { userId: m.pitstop, role: "pitstop" as const };
  await checkIn(booking.id, pia, { package_number: booking.package_number, condition: "good" });
  assert.deepEqual(await states(id), ["waiting", "ready", "waiting", "waiting"]);

  // Three hours in storage, then the next driver comes with the code.
  const code = "123456";
  await pool.query(`UPDATE pitstop_bookings SET stored_at = NOW() - INTERVAL '170 minutes', release_code_hash = $2 WHERE id = $1`, [
    booking.id, createHash("sha256").update(`${booking.id}:${code}`).digest("hex"),
  ]);
  const closed = await release(booking.id, pia, code);
  assert.equal(closed.fee, 4.5);
  const storage = (await shares(id))[3];
  assert.deepEqual([storage.status, storage.amount_cents - storage.unused_cents], ["ready", 450]);
  assert.equal((await payeeBalances(pool, m.pitstop, false)).pending_cents, 450);
  await updateOrderStatus(id, "DELIVERED", buyerOf(m));
  const back = await pool.query(`SELECT amount_cents, status FROM refunds WHERE order_id = $1`, [id]);
  assert.deepEqual(back.rows, [{ amount_cents: storage.amount_cents - 450, status: "done" }]);
  await waitOver(id);
  await sweepShares();
  assert.equal((await accountOf(m.pitstop)).pending, 450);
  assert.deepEqual(await states(id), ["released", "released", "released", "released"]);
  await assertBooksMatch(stripe);
});

test("a problem keeps the money until the System Admin lifts the hold", { skip: needsDatabase }, async () => {
  const id = await delivered();
  await assert.rejects(reportBuyerProblem(id, m.seller, "damaged", "Half of them are brown"), /not found/);
  await reportBuyerProblem(id, m.buyer, "damaged", "Half of them are brown");
  await assert.rejects(reportBuyerProblem(id, m.buyer, "damaged", "Half of them are brown"), /already reported/);
  assert.match((await getCardPaymentView(id, "buyer"))!.report_blocked!, /already reported/);
  for (const who of [m.admin, m.seller]) assert.ok((await noticesOf(who)).includes(`The buyer reports a problem with order #${id}`));
  assert.ok((await noticesOf(m.drivers[1])).includes(`Money of order #${id} is on hold`));
  await waitOver(id);
  await sweepShares();
  assert.equal(await releaseShare(Number((await shares(id))[0].id)), false);
  assert.deepEqual(await states(id), ["ready", "ready", "ready", "cancelled"]);

  const [hold] = await listHolds(id);
  assert.equal(hold.reason, "Damaged or spoiled: Half of them are brown");
  await liftHold(hold.id, m.admin, "The photos show good apples");
  await assert.rejects(liftHold(hold.id, m.admin, "Again"), /already lifted/);
  assert.ok((await noticesOf(m.buyer)).includes(`Your report about order #${id} is closed`));
  await sweepShares();
  assert.deepEqual(await states(id), ["released", "released", "released", "cancelled"]);
  await assert.rejects(addAdminHold(id, m.admin, "Just to be sure"), /no money of this order left/);

  // Too late: two weeks after the delivery.
  await pool.query(`UPDATE order_status_history SET timestamp = NOW() - INTERVAL '15 days' WHERE order_id = $1`, [id]);
  await assert.rejects(reportBuyerProblem(id, m.buyer, "other", "Something came up"), /until 14 days after/);
});

test("damage at the Pit-Stop holds the money, and the provider cannot lift that", { skip: needsDatabase }, async () => {
  const { id } = await onTheRoad();
  const [booking] = await listOrderBookings(id, adminCtx());
  await reportProblem(booking.id, { userId: m.pitstop, role: "pitstop" }, { kind: "late" });
  assert.equal((await listHolds(id)).length, 0, "a late driver is no reason to hold money");
  await dropOff(booking.id, m.drivers[0], { condition: "good" });
  await checkIn(booking.id, { userId: m.pitstop, role: "pitstop" }, { package_number: booking.package_number, condition: "damaged" });
  await resolveProblem(booking.id, { userId: m.pitstop, role: "pitstop" });
  const holds = await listHolds(id);
  assert.deepEqual(holds.map((h) => [h.kind, h.lifted_at]), [["pitstop", null]]);
  await waitOver(id);
  await sweepShares();
  assert.equal((await states(id))[1], "ready");
});

test("delivered without the last driver ever starting: only that share waits for the System Admin", { skip: needsDatabase }, async () => {
  const { id } = await onTheRoad();
  await markDelivered(id, m.admin);
  const holds = await listHolds(id);
  const rows = await shares(id);
  assert.deepEqual(holds.map((h) => [h.kind, h.allocation_id]), [["leg", Number(rows[2].id)]]);
  await waitOver(id);
  await sweepShares();
  assert.deepEqual(await states(id), ["released", "released", "ready", "cancelled"]);
});

test("a cancelled order releases nothing by itself", { skip: needsDatabase }, async () => {
  const { id, segments } = await onTheRoad();
  await updateSegmentLegStatus(segments[1], "in_transit", driverCtx(m.drivers[1]));
  await cancelOrder(id, adminCtx(), "The goods are spoiled");
  await waitOver(id);
  await sweepShares();
  await settleOrder(id);
  assert.deepEqual(await states(id), ["waiting", "ready", "waiting", "cancelled"]);
});

test("somebody who is not registered yet: the money waits for them", { skip: needsDatabase }, async () => {
  const eve = m.drivers[1];
  await pool.query(`DELETE FROM payout_accounts WHERE user_id = $1`, [eve]);
  const id = await delivered();
  assert.ok((await noticesOf(eve)).includes("Register for payouts to receive your money"));
  await waitOver(id);
  await sweepShares();
  assert.deepEqual(await states(id), ["released", "released", "ready", "cancelled"]);
  await register(stripe, eve);
  await sweepShares();
  assert.deepEqual(await states(id), ["released", "released", "released", "cancelled"]);
  assert.ok((await accountOf(eve)).pending > 0);
});

test("answers that get lost never pay twice", { skip: needsDatabase }, async () => {
  const id = await delivered();
  await waitOver(id);
  const [goods, leg1, leg2] = (await shares(id)).map((s) => Number(s.id));
  const sent = () => [...stripe.transfers.values()].filter((t) => t.transfer_group === `mdtms-order-${id}`);

  // Stripe did it, the answer is lost.
  stripe.failNext(/POST \/v1\/transfers$/, { after: true });
  await assert.rejects(releaseShare(goods));
  assert.deepEqual([(await states(id))[0], sent().length], ["releasing", 1]);
  assert.equal(await releaseShare(goods), false, "left alone for ten minutes");
  await waitOver(id);
  assert.equal(await releaseShare(goods), true);
  assert.deepEqual([(await states(id))[0], sent().length], ["released", 1]);

  // It never reached Stripe: a new try under a new key.
  stripe.failNext(/POST \/v1\/transfers$/);
  await assert.rejects(releaseShare(leg1));
  await waitOver(id);
  assert.equal(await releaseShare(leg1), true);
  assert.equal(stripe.calls.filter((c) => c.path === "/v1/transfers" && c.method === "POST").pop()!.key, `mdtms-transfer-${leg1}-2`);

  // Refused three times: the System Admin hears of it.
  for (let i = 0; i < 3; i += 1) {
    stripe.failNext(/POST \/v1\/transfers$/, { status: 400, code: "balance_insufficient" });
    await assert.rejects(releaseShare(leg2));
    assert.equal(await releaseShare(leg2), false);
    await waitOver(id);
  }
  assert.ok((await noticesOf(m.admin)).includes(`Money for order #${id} is stuck`));
  // Two at the same moment: one of them does it.
  assert.deepEqual((await Promise.all([releaseShare(leg2), releaseShare(leg2)])).sort(), [false, true]);
  assert.equal(sent().length, 3);
  // A hold placed while an answer was lost stops a new try.
  const other = await delivered();
  await waitOver(other);
  const share = Number((await shares(other))[0].id);
  stripe.failNext(/POST \/v1\/transfers$/);
  await assert.rejects(releaseShare(share));
  await addAdminHold(other, m.admin, "Looking into it");
  await waitOver(other);
  assert.equal(await releaseShare(share), false);
  assert.equal((await states(other))[0], "ready");
  await assertBooksMatch(stripe);
});

test("a finished job is noticed even when the moment was missed", { skip: needsDatabase }, async () => {
  const { id, segments } = await onTheRoad();
  await pool.query(`UPDATE segment_confirmations SET leg_status = 'in_transit' WHERE segment_id = $1`, [segments[1]]);
  await sweepShares();
  assert.equal((await states(id))[1], "waiting");
  await pool.query(`UPDATE card_payments SET shares_checked_at = NOW() - INTERVAL '11 minutes' WHERE order_id = $1`, [id]);
  await sweepShares();
  assert.equal((await states(id))[1], "ready");
});
