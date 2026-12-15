import { closeTestDatabase, needsDatabase, openTestDatabase } from "../testing/testDatabase";
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { pool } from "../database";
import { addListing, arrangeDelivery, buyerOf, driverCtx, findRoute, openMarket, placeOrder, sellerOf, type Market } from "../testing/market";
import { StripeStandIn } from "../testing/stripeStandIn";
import { createOrderByReceiver } from "./order.service";
import { searchApprovedStorages } from "./pitstop.service";
import { acceptOrder } from "./productOrder.service";
import { broadcastText, getProductById, getProductPreview, productOffer, setProductStatus } from "./product.service";
import { confirmSegment, selectRoute } from "./route_confirmation.service";
import { getPaymentSettings, updatePaymentSettings } from "./paymentSettings.service";
import { requestRoutes } from "./sellerOrder.service";
import { updateSegmentLegStatus } from "./segment_tracking.service";
import { resolveHandoverPitstops } from "./zoneCapability.service";

const stripe = new StripeStandIn();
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
beforeEach(async (t) => {
  if (needsDatabase) return t && undefined;
  await updatePaymentSettings({ payouts_required: false });
  m = await openMarket();
});

/** The rule is on and the time to register is over. */
async function ruleInForce(): Promise<void> {
  await updatePaymentSettings({ payouts_required: true, grace_days: 14 });
  const s = await getPaymentSettings({ fresh: true });
  await pool.query(`UPDATE system_settings SET value = $1 WHERE key = 'payment_settings'`, [
    JSON.stringify({ ...s, payouts_required_since: new Date(Date.now() - 20 * 86400_000).toISOString() }),
  ]);
  await getPaymentSettings({ fresh: true });
}

async function register(userId: number): Promise<void> {
  await pool.query(
    `INSERT INTO payout_accounts (user_id, livemode, stripe_account_id, status) VALUES ($1, FALSE, $2, 'active')
     ON CONFLICT (user_id, livemode) DO UPDATE SET status = 'active'`,
    [userId, `acct_rule_${userId}`]
  );
}

test("an unregistered seller offers pick-up with cash, or nothing", () => {
  assert.deepEqual(productOffer(["mdtms", "pickup"], ["cash", "cod", "online"], false), {
    delivery_options: ["mdtms", "pickup"], payment_methods: ["cash", "cod", "online"], limited: false, card: false,
  });
  assert.equal(productOffer(["mdtms"], ["online"], false, true).card, true);
  const nothing = { delivery_options: [], payment_methods: [], limited: true, card: false };
  assert.deepEqual(productOffer(["mdtms", "pickup"], ["cash", "online"], true, true), { ...nothing, delivery_options: ["pickup"], payment_methods: ["cash"] });
  assert.deepEqual(productOffer(["mdtms"], ["cash"], true), nothing);
  assert.deepEqual(productOffer(["pickup"], ["online"], true), nothing);
});

test("with the rule off an order runs exactly as before", { skip: needsDatabase }, async () => {
  const order = await placeOrder(m, await addListing(m), { pay: "cod" });
  const { segments } = await arrangeDelivery(m, order.id);
  assert.equal(segments.length, 2);
  assert.equal((await resolveHandoverPitstops(m.zones))[0]?.id, m.storage);
});

test("sellers: limited offer, no delivery orders, and back to normal once registered", { skip: needsDatabase }, async () => {
  const both = await addListing(m);
  const deliveryOnly = await addListing(m, { delivery: ["mdtms"], publish: false });
  const waiting = await placeOrder(m, both, { pay: "cod" });
  await ruleInForce();

  const listing = (await getProductById(both))!;
  assert.deepEqual(listing.delivery_options, ["mdtms", "pickup"]);
  assert.deepEqual(listing.offer, { delivery_options: ["pickup"], payment_methods: ["cash"], limited: true, card: false });
  assert.match(broadcastText(listing), /Pick up from the seller/);
  assert.ok(broadcastText(listing).includes(`Sold by ${listing.seller_company || listing.seller_name}`));
  assert.equal((await getProductPreview(both)).available, true);
  await assert.rejects(setProductStatus(deliveryOnly, { userId: m.seller, isAdmin: false }, "publish"), /cannot order this item yet/);
  await assert.rejects(placeOrder(m, both, { pay: "cod" }), /only offers pick-up/);
  await assert.rejects(placeOrder(m, both, { how: "pickup", pay: "online" }), /only takes cash/);
  const cash = await placeOrder(m, both, { how: "pickup", pay: "cash" });
  assert.equal((await acceptOrder(cash.id, sellerOf(m))).tracking_status, "CONFIRMED");

  await assert.rejects(acceptOrder(waiting.id, sellerOf(m)), /Register for payouts before you accept/);
  await assert.rejects(acceptOrder(waiting.id, { userId: m.admin, role: "admin" }), /has not registered/);
  assert.equal((await getProductById(both))!.stock_qty, 48, "a refused order takes no stock");
  await pool.query(`UPDATE users SET lat = 43.65, lng = -79.38 WHERE id = $1`, [m.seller]);
  await assert.rejects(
    createOrderByReceiver(buyerOf(m), { sender_user_id: m.seller, destination_address: "x", destination_lat: 43.7, destination_lng: -79.4 } as never),
    /cannot take MDTMS deliveries/
  );

  await register(m.seller);
  assert.equal((await getProductById(both))!.offer.limited, false);
  assert.equal((await acceptOrder(waiting.id, sellerOf(m))).tracking_status, "CONFIRMED");
});

test("drivers and Pit-Stops: not offered and cannot accept until registered", { skip: needsDatabase }, async () => {
  const product = await addListing(m);
  const order = await placeOrder(m, product, { pay: "cod" });
  await acceptOrder(order.id, sellerOf(m));
  const route = await findRoute(m, order.id);
  await selectRoute(order.id, route.route_id, m.seller, sellerOf(m));
  const planned = await placeOrder(m, product, { pay: "cod" });
  await acceptOrder(planned.id, sellerOf(m));
  const plannedRoute = await findRoute(m, planned.id);
  await ruleInForce();
  await register(m.seller);
  await register(m.drivers[0]);

  await confirmSegment(route.segments[0].segment_id, m.drivers[0], driverCtx(m.drivers[0]));
  await assert.rejects(confirmSegment(route.segments[1].segment_id, m.drivers[1], driverCtx(m.drivers[1])), /Register for payouts/);
  assert.equal((await searchApprovedStorages({})).length, 0);
  assert.deepEqual(await resolveHandoverPitstops(m.zones), [null]);

  // A new order finds no way through the unregistered driver.
  const second = await placeOrder(m, product, { pay: "cod" });
  await acceptOrder(second.id, sellerOf(m));
  const found = await requestRoutes(second.id, sellerOf(m));
  assert.ok(!found.comparison.routes.some((r) => r.segments.some((s) => s.transporter_id === m.drivers[1])));
  await assert.rejects(selectRoute(planned.id, plannedRoute.route_id, m.seller, sellerOf(m)), /Eve Driver cannot take deliveries until they register/);

  await register(m.drivers[1]);
  await register(m.pitstop);
  assert.equal((await searchApprovedStorages({})).length, 1);
  await confirmSegment(route.segments[1].segment_id, m.drivers[1], driverCtx(m.drivers[1]));
  assert.ok((await requestRoutes(second.id, sellerOf(m))).comparison.routes.length > 0);
});

test("a job that was accepted before the rule can be finished", { skip: needsDatabase }, async () => {
  const order = await placeOrder(m, await addListing(m), { pay: "cod" });
  const { segments } = await arrangeDelivery(m, order.id);
  await ruleInForce();
  await pool.query(`UPDATE orders SET tracking_status = 'PICKUP_AVAILABLE', pickup_ready_at = NOW() WHERE id = $1`, [order.id]);
  await updateSegmentLegStatus(segments[0], "picked_up", driverCtx(m.drivers[0]));
  await updateSegmentLegStatus(segments[1], "in_transit", driverCtx(m.drivers[1]));
});
