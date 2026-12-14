import { closeTestDatabase, needsDatabase, openTestDatabase } from "../testing/testDatabase";
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { pool } from "../database";
import { addListing, arrangeDelivery, buyerOf, driverCtx, findRoute, openMarket, placeOrder, sellerOf, type Market } from "../testing/market";
import { assertBooksMatch, deliverMessages, openForCards, openPage, orderBooks, payByCard } from "../testing/payments";
import { noticesOf } from "../testing/people";
import { StripeStandIn } from "../testing/stripeStandIn";
import { updateOrderAsAdmin } from "./admin.service";
import { checkOrderPayment, checkPayment, getCardPaymentView, startCardPayment, sweepCardPayments } from "./cardPayment.service";
import { closeWithDeliveryCode, renewDeliveryCode } from "./deliveryCode.service";
import { payeeBalances } from "./ledger.service";
import { getOrderById } from "./order.service";
import { updateOrderStatus } from "./order_status.service";
import { changePaymentType, getOrderPayment, setPaymentStatus } from "./payment.service";
import { updatePaymentSettings } from "./paymentSettings.service";
import { currencyOverview, switchToCanadianDollars } from "./platformCurrency.service";
import { createProduct, getProductById } from "./product.service";
import { acceptOrder, cancelOrder, markCollected } from "./productOrder.service";
import { sweepRefunds } from "./refund.service";
import { applyManualSegmentCost } from "./routeCost.service";
import { listTransporterConfirmations, rejectSegment, selectRoute, sendConfirmationToTransporters } from "./route_confirmation.service";
import { updateSegmentLegStatus } from "./segment_tracking.service";
import { markReadyForCollection } from "./sellerOrder.service";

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

const order = async (id: number) => (await getOrderById(id, adminCtx()))!;
const payments = async (orderId: number) => (await pool.query(`SELECT * FROM card_payments WHERE order_id = $1 ORDER BY id`, [orderId])).rows;
const refunds = async (orderId: number) => (await pool.query(`SELECT * FROM refunds WHERE order_id = $1 ORDER BY id`, [orderId])).rows;
const shares = async (orderId: number) => (await pool.query(`SELECT * FROM earning_allocations WHERE order_id = $1 ORDER BY id`, [orderId])).rows;
const refused = (pattern: RegExp, status: number) => (err: unknown) => {
  assert.match((err as Error).message, pattern);
  assert.equal((err as { status?: number }).status, status);
  return true;
};

/** A delivery order by card that every driver confirmed. */
async function deliveryOrder(): Promise<{ id: number; route_id: number; segments: number[] }> {
  const placed = await placeOrder(m, await addListing(m));
  return { id: placed.id, ...(await arrangeDelivery(m, placed.id)) };
}
async function pickupOrder(): Promise<number> {
  const placed = await placeOrder(m, await addListing(m), { how: "pickup" });
  await acceptOrder(placed.id, sellerOf(m));
  return placed.id;
}

test("delivery: the buyer pays one clear total once every driver has confirmed", { skip: needsDatabase }, async () => {
  const product = await addListing(m);
  assert.equal((await getProductById(product))!.offer.card, true);
  const { id } = await placeOrder(m, product);
  assert.equal((await order(id)).card_payment, true);
  await assert.rejects(startCardPayment(id, m.buyer), refused(/seller has accepted the order and every driver has confirmed/, 409));
  await acceptOrder(id, sellerOf(m));
  await assert.rejects(startCardPayment(id, m.buyer), refused(/every driver has confirmed/, 409));
  assert.ok(!(await noticesOf(m.buyer)).some((t) => t.startsWith("Pay ")), "nothing to pay yet");

  const route = await findRoute(m, id);
  await selectRoute(id, route.route_id, m.seller, sellerOf(m));
  const { confirmSegment } = await import("./route_confirmation.service");
  for (const s of route.segments) await confirmSegment(s.segment_id, s.transporter_id, driverCtx(s.transporter_id));
  const due = (await getCardPaymentView(id, "buyer"))!;
  assert.equal(due.state, "due");
  assert.equal(due.mode, "test");
  assert.deepEqual(due.lines.map((l) => l.kind), ["goods", "transport", "transport", "storage", "platform"]);
  assert.equal(due.lines[0].amount, 80);
  assert.equal(Math.round(due.lines.reduce((sum, l) => sum + l.amount, 0) * 100), Math.round(due.total! * 100), "the lines add up to the total");
  assert.ok((await noticesOf(m.buyer)).some((t) => t === `Pay CA$${due.total!.toFixed(2)} for order #${id}`));
  await assert.rejects(startCardPayment(id, m.seller), refused(/not found/, 404));

  // Nothing leaves before the payment.
  await assert.rejects(updateOrderStatus(id, "PICKUP_AVAILABLE", sellerOf(m)), refused(/has not paid yet/, 409));
  await pool.query(`UPDATE orders SET pickup_ready_at = NOW() WHERE id = $1`, [id]);
  await assert.rejects(updateSegmentLegStatus(route.segments[0].segment_id, "picked_up", driverCtx(m.drivers[0])), refused(/has not paid yet/, 409));
  await pool.query(`UPDATE orders SET pickup_ready_at = NULL WHERE id = $1`, [id]);
  await assert.rejects(setPaymentStatus(id, sellerOf(m), "paid"), refused(/keeps the record by itself/, 409));

  await payByCard(stripe, id, m.buyer);
  const paid = await order(id);
  assert.equal(paid.payment_status, "paid");
  const view = (await getCardPaymentView(id, "buyer"))!;
  assert.equal(view.state, "paid");
  assert.equal(view.total, due.total);
  assert.match(view.delivery_code!, /^\d{6}$/);
  for (const who of ["seller", "admin"] as const) assert.equal((await getCardPaymentView(id, who))!.delivery_code, null);
  const seller = (await getCardPaymentView(id, "seller"))!;
  assert.deepEqual([seller.lines.map((l) => l.kind), seller.total], [["goods"], null]);

  const rows = await shares(id);
  assert.deepEqual(rows.map((r) => [r.task_id, r.payee_user_id, r.status]), [
    [`${id}-GOODS`, m.seller, "waiting"], [`${id}-LEG1`, m.drivers[0], "waiting"], [`${id}-LEG2`, m.drivers[1], "waiting"], [`${id}-STORE1`, m.pitstop, "waiting"],
  ]);
  assert.equal((await payeeBalances(pool, m.seller, false)).pending_cents, 8000);
  assert.equal((await payeeBalances(pool, m.pitstop, false)).pending_cents, 0, "storage is not earned before it is used");
  assert.equal((await orderBooks(id)).storage_held, -rows[3].amount_cents);
  assert.ok((await noticesOf(m.seller)).includes(`Order #${id} is paid`));
  await updateOrderStatus(id, "PICKUP_AVAILABLE", sellerOf(m));
  await assertBooksMatch(stripe);
});

test("one payment is recorded once, however often MDTMS hears of it", { skip: needsDatabase }, async () => {
  const id = await pickupOrder();
  const [first, second] = [await openPage(id, m.buyer), await openPage(id, m.buyer)];
  assert.equal(first, second, "pressing Pay twice opens the same page");
  stripe.pay(first);
  const messages = stripe.takeMessages();
  const { receiveStripeEvent, processStripeEvent } = await import("./stripeEvents.service");
  const payment = Number((await payments(id))[0].id);
  const eventId = await receiveStripeEvent(Buffer.from(messages[0].payload), messages[0].signature);
  await Promise.all([processStripeEvent(eventId!), checkPayment(payment), checkPayment(payment), checkOrderPayment(id, m.buyer)]);
  assert.equal(await receiveStripeEvent(Buffer.from(messages[0].payload), messages[0].signature), null, "a repeated message is dropped");
  assert.deepEqual(await startCardPayment(id, m.buyer), { paid: true });

  assert.equal((await payments(id)).length, 1);
  assert.equal((await shares(id)).length, 1);
  const written = await pool.query(`SELECT reference FROM ledger_transactions WHERE order_id = $1 ORDER BY id`, [id]);
  assert.deepEqual(written.rows.map((r) => r.reference), [`payment:${payment}`, `stripe-fee:${payment}`]);
  assert.equal((await noticesOf(m.seller)).filter((t) => t === `Order #${id} is paid`).length, 1);
  await assertBooksMatch(stripe);
});

test("a change to the order closes the page, and a late payment goes straight back", { skip: needsDatabase }, async () => {
  // The quantity changes: the old page is closed and the new one has the new amount.
  const id = await pickupOrder();
  const old = await openPage(id, m.buyer);
  await updateOrderAsAdmin(id, m.admin, { quantity: 3 });
  assert.equal(stripe.sessions.get(old)!.status, "expired");
  const next = await openPage(id, m.buyer);
  assert.equal(stripe.sessions.get(next)!.amount_total, 13200, "3 boxes of 40 and 10%");

  // Cancelled while Stripe is out of reach: the page stays open and the buyer still pays.
  stripe.failNext(/POST .*\/expire$/);
  await cancelOrder(id, buyerOf(m), "Changed my mind");
  assert.equal((await order(id)).tracking_status, "CANCELLED");
  stripe.pay(next);
  await deliverMessages(stripe);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await deliverMessages(stripe);
  assert.deepEqual((await payments(id)).map((p) => p.status), ["expired", "stray"]);
  const [back] = await refunds(id);
  assert.deepEqual([back.kind, back.status, back.amount_cents], ["stray", "done", 13200]);
  assert.equal((await order(id)).payment_status, "unpaid", "the order itself was never paid");
  assert.equal((await shares(id)).length, 0);
  assert.ok((await noticesOf(m.buyer)).includes("CA$132.00 is on its way back to your card"));
  await assertBooksMatch(stripe);
});

test("a driver steps back before the payment, not after it", { skip: needsDatabase }, async () => {
  const { id, route_id, segments } = await deliveryOrder();
  const page = await openPage(id, m.buyer);
  await rejectSegment(segments[1], m.drivers[1], "My van broke down", driverCtx(m.drivers[1]));
  assert.equal(stripe.sessions.get(page)!.status, "expired");
  await assert.rejects(startCardPayment(id, m.buyer), refused(/every driver has confirmed/, 409));

  const again = await deliveryOrder();
  await payByCard(stripe, again.id, m.buyer);
  await assert.rejects(rejectSegment(again.segments[1], m.drivers[1], "No", driverCtx(m.drivers[1])), refused(/already paid for this delivery/, 409));
  await assert.rejects(sendConfirmationToTransporters(again.route_id, sellerOf(m)), refused(/already paid/, 409));
  await assert.rejects(applyManualSegmentCost(again.segments[0], 99, adminCtx()), refused(/can no longer change/, 409));
  await assert.rejects(changePaymentType(again.id, buyerOf(m), "cash"), refused(/already recorded/, 409));
  await assert.rejects(updateOrderAsAdmin(again.id, m.admin, { quantity: 5 }), refused(/Cancel the order, so the money goes back/, 409));
  assert.equal((await order(again.id)).route_selection_status, "confirmed");
  assert.ok(route_id !== again.route_id);
});

test("cancelling a paid order: only the System Admin for a delivery, and everything goes back", { skip: needsDatabase }, async () => {
  const { id } = await deliveryOrder();
  await payByCard(stripe, id, m.buyer);
  await assert.rejects(cancelOrder(id, buyerOf(m), ""), refused(/Ask the System Admin/, 409));
  await assert.rejects(cancelOrder(id, sellerOf(m), ""), refused(/Ask the System Admin/, 409));
  await cancelOrder(id, adminCtx(), "The buyer asked for it");
  await deliverMessages(stripe);

  const [payment] = await payments(id);
  const [back] = await refunds(id);
  assert.deepEqual([back.kind, back.status, back.amount_cents], ["cancelled", "done", payment.amount_cents]);
  assert.equal((await order(id)).payment_status, "refunded");
  assert.equal((await getCardPaymentView(id, "buyer"))!.state, "refunded");
  for (const s of await shares(id)) assert.deepEqual([s.status, s.refunded_cents], ["cancelled", s.amount_cents]);
  for (const who of [m.seller, ...m.drivers, m.pitstop]) assert.equal((await payeeBalances(pool, who, false)).pending_cents, 0);
  // Only Stripe's own fee is gone, out of the platform's pocket.
  assert.deepEqual(await orderBooks(id), { stripe_balance: -payment.fee_cents, stripe_fees: payment.fee_cents });
  await assertBooksMatch(stripe);
});

test("cancelled after the goods left: the money waits for the System Admin", { skip: needsDatabase }, async () => {
  const { id, segments } = await deliveryOrder();
  await payByCard(stripe, id, m.buyer);
  await updateOrderStatus(id, "PICKUP_AVAILABLE", sellerOf(m));
  await updateSegmentLegStatus(segments[0], "picked_up", driverCtx(m.drivers[0]));
  await cancelOrder(id, adminCtx(), "The goods are spoiled");
  assert.deepEqual([(await refunds(id)).length, (await order(id)).payment_status], [0, "paid"]);
  assert.ok((await noticesOf(m.admin)).includes(`Decide about the money of order #${id}`));
  assert.ok((await shares(id)).every((s) => s.status === "waiting"));
});

test("pick-up: pay after the seller accepts, and the buyer's code closes the order", { skip: needsDatabase }, async () => {
  const id = await pickupOrder();
  assert.ok((await noticesOf(m.buyer)).includes(`Pay CA$88.00 for order #${id}`));
  await assert.rejects(markReadyForCollection(id, sellerOf(m)), refused(/has not paid yet/, 409));
  await assert.rejects(markCollected(id, buyerOf(m)), refused(/has not paid yet/, 409));
  await payByCard(stripe, id, m.buyer);
  await markReadyForCollection(id, sellerOf(m));
  await assert.rejects(markCollected(id, sellerOf(m)), refused(/delivery code/, 409));

  const code = (await getCardPaymentView(id, "buyer"))!.delivery_code!;
  const wrong = code === "000000" ? "111111" : "000000";
  await assert.rejects(closeWithDeliveryCode(id, buyerOf(m), code), refused(/Only the seller/, 403));
  for (let left = 4; left >= 1; left -= 1) await assert.rejects(closeWithDeliveryCode(id, sellerOf(m), wrong), refused(new RegExp(`${left} tr`), 422));
  await assert.rejects(closeWithDeliveryCode(id, sellerOf(m), wrong), refused(/Too many wrong codes/, 429));
  await assert.rejects(closeWithDeliveryCode(id, sellerOf(m), code), refused(/Too many wrong codes/, 429));
  await assert.rejects(renewDeliveryCode(id, m.seller), refused(/no delivery code/, 404));
  await renewDeliveryCode(id, m.buyer);
  await closeWithDeliveryCode(id, sellerOf(m), (await getCardPaymentView(id, "buyer"))!.delivery_code!);
  assert.equal((await order(id)).tracking_status, "DELIVERED");
  assert.equal((await getCardPaymentView(id, "buyer"))!.delivery_code, null);
  await assert.rejects(cancelOrder(id, adminCtx(), ""), refused(/cannot be cancelled/, 409));
});

test("delivery: only the last driver enters the code, and only with the goods", { skip: needsDatabase }, async () => {
  const { id, segments } = await deliveryOrder();
  const unpaid = (await listTransporterConfirmations(driverCtx(m.drivers[0]))).find((s) => s.segment_id === segments[0])!;
  assert.match(unpaid.card!.waiting!, /The buyer has not paid yet/);
  await payByCard(stripe, id, m.buyer);
  const code = (await getCardPaymentView(id, "buyer"))!.delivery_code!;
  const { getDriverSegmentView } = await import("./driverInbox.service");
  // The driver's list of shipments and the page of one leg say the same.
  const cardOf = async (leg: 0 | 1) => {
    const page = (await getDriverSegmentView(segments[leg], m.drivers[leg])).card;
    const list = await listTransporterConfirmations(driverCtx(m.drivers[leg]));
    assert.deepEqual(list.find((s) => s.segment_id === segments[leg])!.card, page);
    return page;
  };
  await updateOrderStatus(id, "PICKUP_AVAILABLE", sellerOf(m));
  await updateSegmentLegStatus(segments[0], "picked_up", driverCtx(m.drivers[0]));
  await assert.rejects(closeWithDeliveryCode(id, driverCtx(m.drivers[0]), code), refused(/Only the driver who brings/, 403));
  await assert.rejects(closeWithDeliveryCode(id, sellerOf(m), code), refused(/Only the driver who brings/, 403));
  await assert.rejects(closeWithDeliveryCode(id, driverCtx(m.drivers[1]), code), refused(/Mark the goods as with you/, 409));
  assert.deepEqual(await cardOf(1), { waiting: null, enter_code: false });
  await updateSegmentLegStatus(segments[1], "in_transit", driverCtx(m.drivers[1]));
  assert.deepEqual(await cardOf(1), { waiting: null, enter_code: true });
  assert.deepEqual(await cardOf(0), { waiting: null, enter_code: false });
  await closeWithDeliveryCode(id, driverCtx(m.drivers[1]), code);
  assert.equal((await order(id)).tracking_status, "DELIVERED");
  assert.deepEqual(await cardOf(1), { waiting: null, enter_code: false });
  assert.ok((await noticesOf(m.buyer)).includes("Shipment delivered"));
});

test("answers that get lost never charge or refund twice", { skip: needsDatabase }, async () => {
  const id = await pickupOrder();
  stripe.failNext(/POST \/v1\/checkout\/sessions$/, { after: true });
  await assert.rejects(startCardPayment(id, m.buyer));
  await payByCard(stripe, id, m.buyer);
  assert.deepEqual((await payments(id)).map((p) => p.status), ["failed", "paid"]);

  // The seller cancels; Stripe sends the refund but its answer is lost.
  stripe.failNext(/POST \/v1\/refunds$/, { after: true });
  await cancelOrder(id, sellerOf(m), "Sold out");
  assert.deepEqual((await refunds(id)).map((r) => r.status), ["sending"]);
  assert.equal((await getCardPaymentView(id, "buyer"))!.refunds[0].status, "on_its_way");
  await sweepRefunds();
  assert.deepEqual((await refunds(id)).map((r) => r.status), ["sending"], "not touched again for ten minutes");
  await pool.query(`UPDATE refunds SET try_at = NOW() WHERE order_id = $1`, [id]);
  await sweepRefunds();
  assert.deepEqual((await refunds(id)).map((r) => [r.status, r.attempt]), [["done", 1]]);
  const payment = (await payments(id)).find((p) => p.status === "paid")!;
  assert.equal(stripe.charges.get(payment.charge_id)!.refunded, 8800, "sent once");

  // Refused: tried again later under a new key, and the admin hears of it after three times.
  const other = await pickupOrder();
  await payByCard(stripe, other, m.buyer);
  stripe.failNext(/POST \/v1\/refunds$/, { status: 400, code: "charge_disputed" });
  await cancelOrder(other, sellerOf(m), "Sold out");
  for (let i = 0; i < 2; i += 1) {
    stripe.failNext(/POST \/v1\/refunds$/, { status: 400, code: "charge_disputed" });
    await pool.query(`UPDATE refunds SET try_at = NOW() WHERE order_id = $1`, [other]);
    await sweepRefunds();
  }
  assert.deepEqual((await refunds(other)).map((r) => [r.status, r.failures, r.attempt]), [["ready", 3, 4]]);
  assert.ok((await noticesOf(m.admin)).includes(`A refund for order #${other} is stuck`));
  assert.equal((await order(other)).payment_status, "paid");
  await pool.query(`UPDATE refunds SET try_at = NOW() WHERE order_id = $1`, [other]);
  await sweepRefunds();
  assert.equal((await order(other)).payment_status, "refunded");
  await assertBooksMatch(stripe);
});

test("a refund the buyer's bank sends back reaches the System Admin", { skip: needsDatabase }, async () => {
  const id = await pickupOrder();
  await payByCard(stripe, id, m.buyer);
  await cancelOrder(id, sellerOf(m), "Sold out");
  const [sent] = await refunds(id);
  stripe.finishRefund(sent.stripe_refund_id, "failed");
  await deliverMessages(stripe);
  assert.deepEqual([(await refunds(id))[0].status, (await order(id)).payment_status], ["failed", "paid"]);
  assert.ok((await noticesOf(m.admin)).includes(`A refund for order #${id} failed`));
  assert.equal((await orderBooks(id)).refunds_payable, -8800, "MDTMS still owes it to the buyer");
  await assertBooksMatch(stripe);
});

test("nothing depends on Stripe's messages arriving, and the buyer is reminded once", { skip: needsDatabase }, async () => {
  const id = await pickupOrder();
  const page = await openPage(id, m.buyer);
  await pool.query(`UPDATE orders SET card_due_since = NOW() - INTERVAL '7 hours' WHERE id = $1`, [id]);
  await sweepCardPayments();
  await sweepCardPayments();
  assert.equal((await noticesOf(m.buyer)).filter((t) => t === `Order #${id} is waiting for your payment`).length, 1);

  stripe.pay(page);
  stripe.takeMessages();
  await sweepCardPayments();
  assert.equal((await order(id)).payment_status, "unpaid", "looked at only after ten quiet minutes");
  await pool.query(`UPDATE card_payments SET created_at = NOW() - INTERVAL '11 minutes' WHERE order_id = $1`, [id]);
  await sweepCardPayments();
  assert.equal((await order(id)).payment_status, "paid");

  // The server stopped right after the cancel was saved.
  await pool.query(`UPDATE orders SET tracking_status = 'CANCELLED', cancelled_at = NOW() - INTERVAL '2 minutes', cancelled_by = $2 WHERE id = $1`, [id, m.seller]);
  await sweepCardPayments();
  assert.equal((await order(id)).payment_status, "refunded");
});

test("changing how to pay", { skip: needsDatabase }, async () => {
  const id = await pickupOrder();
  const page = await openPage(id, m.buyer);
  const before = await getOrderPayment(id, buyerOf(m));
  assert.equal(before.payment_type_label, "Card");
  assert.deepEqual(before.status_options, []);
  assert.deepEqual(before.type_options.find((t) => t.value === "online"), { value: "online", label: "Card", card: true });
  const cash = await changePaymentType(id, buyerOf(m), "cash");
  assert.deepEqual([cash.payment_type_label, cash.card], ["Cash", null]);
  assert.equal(stripe.sessions.get(page)!.status, "expired");
  await assert.rejects(startCardPayment(id, m.buyer), refused(/not paid by card/, 409));
  assert.equal((await setPaymentStatus(id, sellerOf(m), "paid")).payment_status, "paid");
  await setPaymentStatus(id, sellerOf(m), "unpaid");
  const card = await changePaymentType(id, buyerOf(m), "online");
  assert.deepEqual([card.payment_type_label, card.card!.state], ["Card", "due"]);
  await payByCard(stripe, id, m.buyer);
  assert.deepEqual((await getOrderPayment(id, sellerOf(m))).events.map((e) => [e.kind, e.new_value]).slice(0, 2), [["status", "paid"], ["type", "card"]]);
});

test("cards stay out of the way: switched off, an unregistered seller, or another currency", { skip: needsDatabase }, async () => {
  const product = await addListing(m);
  const dollars = await addListing(m, { currency: "USD" });
  assert.equal((await getProductById(dollars))!.offer.card, false);
  await pool.query(`UPDATE payout_accounts SET status = 'restricted' WHERE user_id = $1`, [m.seller]);
  assert.equal((await getProductById(product))!.offer.card, false);
  await pool.query(`UPDATE payout_accounts SET status = 'active' WHERE user_id = $1`, [m.seller]);
  const { id } = await placeOrder(m, product);

  await updatePaymentSettings({ card_payments: false });
  const plain = await placeOrder(m, product, { how: "pickup" });
  assert.equal((await order(plain.id)).card_payment, false);
  await acceptOrder(plain.id, sellerOf(m));
  await markReadyForCollection(plain.id, sellerOf(m));
  const view = await getOrderPayment(plain.id, sellerOf(m));
  assert.deepEqual([view.payment_type_label, view.card, view.status_options], ["Online", null, ["paid"]]);
  await markCollected(plain.id, sellerOf(m));
  // An order that was placed with a card payment can still be paid.
  await arrangeDelivery(m, id);
  await payByCard(stripe, id, m.buyer);
  assert.equal((await order(id)).payment_status, "paid");
});

test("a driver's price in another currency cannot be paid by card", { skip: needsDatabase }, async () => {
  await pool.query(`UPDATE driver_zones SET currency = 'USD' WHERE id = $1`, [m.zones[1]]);
  const { id } = await placeOrder(m, await addListing(m));
  await acceptOrder(id, sellerOf(m));
  const route = await findRoute(m, id);
  await assert.rejects(selectRoute(id, route.route_id, m.seller, sellerOf(m)), refused(/Eve Driver's price is in USD/, 409));
});

test("the System Admin switches every price from US to Canadian dollars", { skip: needsDatabase }, async () => {
  const before = await openMarket({ currency: "USD" });
  const listing = await addListing(before, { currency: "USD" });
  const euros = await addListing(before, { currency: "EUR" });
  const placed = await placeOrder(before, listing, { how: "pickup", pay: "cash" });
  const { to_switch } = await currencyOverview();
  assert.ok(to_switch.listings >= 1 && to_switch.zones >= 2);

  const after = await switchToCanadianDollars(before.admin);
  assert.deepEqual([after.default_currency, after.to_switch], ["CAD", { listings: 0, zones: 0 }]);
  const now = (await getProductById(listing))!;
  assert.deepEqual([now.currency, now.price], ["CAD", 40]);
  assert.equal((await getProductById(euros))!.currency, "EUR", "other currencies are left alone");
  assert.equal((await order(placed.id)).product!.currency, "USD", "a placed order keeps its currency");
  const draft = await createProduct(before.seller, { name: "Pears" });
  assert.equal(draft.currency, "CAD", "new listings start in Canadian dollars");
  const log = await pool.query(`SELECT summary FROM admin_audit_log WHERE action = 'payments.currency' ORDER BY id DESC LIMIT 1`);
  assert.match(log.rows[0].summary, /Switched prices from USD to CAD/);
});
