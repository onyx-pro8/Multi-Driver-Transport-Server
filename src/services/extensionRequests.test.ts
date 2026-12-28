import { closeTestDatabase, needsDatabase, openTestDatabase } from "../testing/testDatabase";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { pool } from "../database";
import { addListing, addZone, buyerOf, driverCtx, openMarket, placeOrder, sellerOf, type Market } from "../testing/market";
import { addPerson, noticesOf } from "../testing/people";
import { listTrackedDeliveries } from "./delivery.service";
import { getOrderDriverActivity, listDriverInbox, respondToExtension, sweepDriverRequests } from "./driverInbox.service";
import { previewOrderZoneConnectionsForOrder } from "./orderZoneConnection.service";
import { acceptOrder } from "./productOrder.service";
import { confirmSegment, selectRoute } from "./route_confirmation.service";
import { requestRoutes } from "./sellerOrder.service";
import { recalculateAllZoneConnections } from "./zoneConnection.service";

before(openTestDatabase);
after(closeTestDatabase);

type Place = { lat: number; lng: number };
/** About 4 km past the edge of Dan's zone (South), and about 5 km past the edge of Eve's (North). */
const WEST_PICKUP: Place = { lat: 43.6532, lng: -79.4832 };
const NORTH_DOOR: Place = { lat: 43.78, lng: -79.4 };

/** An accepted order whose addresses are moved, so that no zone covers them. */
async function orderBetween(m: Market, at: { pickup?: Place; door?: Place }): Promise<number> {
  const { id } = await placeOrder(m, await addListing(m));
  if (at.pickup) await pool.query(`UPDATE orders SET sender_lat = $2, sender_lng = $3 WHERE id = $1`, [id, at.pickup.lat, at.pickup.lng]);
  if (at.door) await pool.query(`UPDATE orders SET destination_lat = $2, destination_lng = $3 WHERE id = $1`, [id, at.door.lat, at.door.lng]);
  await acceptOrder(id, sellerOf(m));
  return id;
}

const requestsOf = async (orderId: number) =>
  (
    await pool.query(
      `SELECT id, driver_id, side, status, gap_km::float AS km FROM segment_extension_requests WHERE order_id = $1 ORDER BY id`,
      [orderId]
    )
  ).rows as { id: number; driver_id: number; side: string; status: string; km: number }[];

const lastNotice = async (userId: number) =>
  (await pool.query(`SELECT title, body FROM user_notifications WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [userId])).rows[0] as {
    title: string;
    body: string;
  };

test("the nearest driver goes to a pickup no zone covers, and the extra fee is in the price once", { skip: needsDatabase }, async () => {
  const m = await openMarket();
  const [dan, eve] = m.drivers;
  const orderId = await orderBetween(m, { pickup: WEST_PICKUP });
  assert.match((await previewOrderZoneConnectionsForOrder(orderId, sellerOf(m))).message, /No driver who can take this order covers the pickup yet\. The nearest driver within 25 km/);

  const search = await requestRoutes(orderId, sellerOf(m));
  assert.equal(search.comparison.routes.length, 0);
  assert.equal(search.extension?.status, "asked");
  assert.equal(search.extension?.driver_name, "Dan Driver");
  const [request, ...others] = await requestsOf(orderId);
  assert.equal(others.length, 0);
  assert.deepEqual([request.driver_id, request.side, request.status], [dan, "pickup", "pending"]);
  assert.ok(request.km > 3 && request.km < 6, `${request.km} km from the edge of the zone`);
  assert.equal(search.extension?.message, `Dan Driver was asked to collect the package ${request.km} km outside their zone.`);

  // Searching again does not ask twice.
  assert.equal((await requestRoutes(orderId, sellerOf(m))).extension?.status, "waiting");
  assert.equal((await requestsOf(orderId)).length, 1);

  const [card] = (await listDriverInbox(dan)).extension_requests;
  assert.deepEqual([card.side, card.address, card.target_zone_name], ["pickup", "1 Market Street", null]);
  assert.match((await lastNotice(dan)).body, /The pickup for order #\d+ is [\d.]+ km outside your zone South/);

  await respondToExtension(request.id, dan, { accept: true, extra_fee: 5.5, extra_minutes: 10 });
  const told = await lastNotice(m.seller);
  assert.equal(told.title, `A route now reaches the buyer on order #${orderId}`);
  assert.match(told.body, /Dan Driver will collect the package outside their zone for \$5\.50 extra \(\+10 min\)/);

  for (const again of [1, 2]) {
    const { comparison, extension } = await requestRoutes(orderId, sellerOf(m));
    assert.equal(extension, null);
    const route = comparison.routes.find((r) => r.segments.length === 2);
    assert.ok(route, `a route with both drivers, search ${again}`);
    const [first, second] = route.segments;
    assert.deepEqual([first.transporter_id, second.transporter_id], [dan, eve]);
    const plain = first.breakdown!.sub_total + first.breakdown!.booking_fee;
    assert.equal(first.breakdown?.extension_fee, 5.5);
    assert.equal(first.final_cost, Math.round((plain + 5.5) * 100) / 100);
    assert.equal(second.breakdown?.extension_fee, undefined);
  }

  const route = (await requestRoutes(orderId, sellerOf(m))).comparison.routes.find((r) => r.segments.length === 2)!;
  await selectRoute(orderId, route.route_id, m.seller, sellerOf(m));
  for (const s of route.segments) await confirmSegment(s.segment_id, s.transporter_id, driverCtx(s.transporter_id));
  const tracked = (await listTrackedDeliveries(sellerOf(m))).items.find((d) => d.order_id === orderId);
  assert.deepEqual(tracked!.legs.map((l) => l.extension), [{ km: request.km, fee: 5.5 }, null]);
});

test("a driver is asked for each end, and the route waits for both answers", { skip: needsDatabase }, async () => {
  const m = await openMarket();
  const [dan, eve] = m.drivers;
  const orderId = await orderBetween(m, { pickup: WEST_PICKUP, door: NORTH_DOOR });
  const search = await requestRoutes(orderId, sellerOf(m));
  assert.equal(search.extension?.driver_name, "Dan Driver and Eve Driver");
  const [first, second] = await requestsOf(orderId);
  assert.deepEqual([first.driver_id, first.side, second.driver_id, second.side], [dan, "pickup", eve, "dropoff"]);

  await respondToExtension(first.id, dan, { accept: true, extra_fee: 4 });
  const halfway = await lastNotice(m.seller);
  assert.equal(halfway.title, `Dan Driver said yes on order #${orderId}`);
  assert.match(halfway.body, /not complete yet\. Eve Driver was asked to deliver to the buyer/);

  await respondToExtension(second.id, eve, { accept: true, extra_fee: 3 });
  const { comparison } = await requestRoutes(orderId, sellerOf(m));
  const route = comparison.routes.find((r) => r.segments.length === 2)!;
  assert.deepEqual(route.segments.map((s) => s.breakdown?.extension_fee), [4, 3], "the first driver's fee is not lost");
});

test("after a no the next nearest driver is asked, and nobody is left waiting for nothing", { skip: needsDatabase }, async () => {
  const m = await openMarket();
  const [dan, eve] = m.drivers;
  // Ian is closer to the pickup than Dan, but his zone touches no other.
  const ian = await addPerson(["driver"], { name: "Ian Island" });
  await addZone(ian, "Island", { lat: 43.6532, lng: -79.55 }, 9, "CAD", m.storage);
  await recalculateAllZoneConnections();
  const orderId = await orderBetween(m, { pickup: WEST_PICKUP, door: NORTH_DOOR });

  await requestRoutes(orderId, sellerOf(m));
  let requests = await requestsOf(orderId);
  assert.deepEqual(requests.map((r) => [r.driver_id, r.side]), [[dan, "pickup"], [eve, "dropoff"]], "the zone that links to the buyer comes first");

  await respondToExtension(requests[0].id, dan, { accept: false });
  requests = await requestsOf(orderId);
  assert.deepEqual([requests[2].driver_id, requests[2].side, requests[2].status], [eve, "pickup", "pending"], "Eve could do the whole trip");
  await respondToExtension(requests[2].id, eve, { accept: false });
  requests = await requestsOf(orderId);
  assert.deepEqual([requests[3].driver_id, requests[3].side, requests[3].status], [ian, "pickup", "pending"]);
  assert.ok(requests[3].km < requests[0].km);

  await respondToExtension(requests[3].id, ian, { accept: false });
  requests = await requestsOf(orderId);
  assert.deepEqual(requests.map((r) => r.status), ["declined", "cancelled", "declined", "declined"]);
  assert.match((await lastNotice(m.seller)).body, /Ian Island declined .* Every driver within 25 km of the pickup said no/);
  assert.equal((await lastNotice(m.buyer)).title, `No drivers reach you yet for order #${orderId}`);
  const search = await requestRoutes(orderId, sellerOf(m));
  assert.equal(search.extension?.status, "exhausted");
  assert.equal((await requestsOf(orderId)).length, 4, "nobody is asked for the buyer's end alone");
});

test("no answer in time counts as a no, once per order", { skip: needsDatabase }, async () => {
  const m = await openMarket();
  const orderId = await orderBetween(m, { pickup: WEST_PICKUP, door: NORTH_DOOR });
  await requestRoutes(orderId, sellerOf(m));
  const result = await sweepDriverRequests(new Date(Date.now() + 86400_000));
  assert.equal(result.expired_extensions, 2);
  // Eve's zone is within 25 km of the pickup too, and Dan's of the buyer, so each is asked for the other end.
  const swapped = (await requestsOf(orderId)).filter((r) => r.status === "pending");
  assert.deepEqual(swapped.map((r) => [r.driver_id, r.side]), [[m.drivers[1], "pickup"], [m.drivers[0], "dropoff"]]);

  await sweepDriverRequests(new Date(Date.now() + 86400_000));
  const titles = (await noticesOf(m.seller)).filter((t) => t === `No driver can complete the route for order #${orderId}`);
  assert.equal(titles.length, 1);
});

test("a driver more than 25 km away is not asked", { skip: needsDatabase }, async () => {
  const m = await openMarket();
  const orderId = await orderBetween(m, { pickup: { lat: 43.6532, lng: -79.95 } });
  const { extension } = await requestRoutes(orderId, sellerOf(m));
  assert.equal(extension?.status, "none");
  assert.equal(extension?.message, "No driver within 25 km of the pickup can take this order, so nobody was asked.");
  assert.equal((await requestsOf(orderId)).length, 0);
});

test("the seller is told when a driver only waits for approval", { skip: needsDatabase }, async () => {
  const m = await openMarket();
  const [dan, eve] = m.drivers;
  const order = await placeOrder(m, await addListing(m));
  await acceptOrder(order.id, sellerOf(m));
  const wait = (id: number, status: string) => pool.query(`UPDATE driver_approvals SET status = $2 WHERE user_id = $1`, [id, status]);

  await wait(dan, "pending");
  let preview = await previewOrderZoneConnectionsForOrder(order.id, sellerOf(m));
  assert.equal(preview.left_out_note, "Dan Driver's zone completes the route, but the System Admin has not approved this driver yet.");
  assert.ok(preview.message.endsWith(preview.left_out_note!));
  const search = await requestRoutes(order.id, sellerOf(m));
  assert.ok(search.extension?.message.endsWith(preview.left_out_note!));

  await wait(eve, "pending");
  preview = await previewOrderZoneConnectionsForOrder(order.id, sellerOf(m));
  assert.equal(
    preview.left_out_note,
    "The zones of Dan Driver and Eve Driver together complete the route, but the System Admin has not approved these drivers yet."
  );

  // A driver who was turned down is not one who waits.
  await wait(dan, "rejected");
  preview = await previewOrderZoneConnectionsForOrder(order.id, sellerOf(m));
  assert.equal(preview.left_out_note, "Eve Driver's zone covers the drop-off, but the System Admin has not approved this driver yet.");

  await wait(dan, "approved");
  await wait(eve, "approved");
  preview = await previewOrderZoneConnectionsForOrder(order.id, buyerOf(m));
  assert.deepEqual([preview.status, preview.left_out_note], ["connected", null]);
});

test("an order can have any number of boxes, and a driver's maximum is for the whole order", { skip: needsDatabase }, async () => {
  const m = await openMarket();
  const [dan, eve] = m.drivers;
  // 24 boxes of 5 lb: each is far below what a driver carries, together they are 120 lb.
  const order = await placeOrder(m, await addListing(m), { quantity: 24 });
  assert.deepEqual(order.packages.map((p) => [p.count, p.weight_lbs]), [[24, 5]]);
  assert.deepEqual([order.weight_lbs, order.dimensions], [120, "24 packages of 10 × 8 × 6 in"]);
  await acceptOrder(order.id, sellerOf(m));
  const carries = (zoneId: number, lbs: number) => pool.query(`UPDATE driver_zones SET max_weight_lbs = $2 WHERE id = $1`, [zoneId, lbs]);

  await carries(m.zones[0], 119);
  const search = await requestRoutes(order.id, sellerOf(m));
  assert.equal(search.comparison.routes.length, 0);
  const why = "Dan Driver's zone covers the pickup but can't take this order: it weighs 120 lb and this driver carries up to 119 lb.";
  const preview = await previewOrderZoneConnectionsForOrder(order.id, sellerOf(m));
  assert.ok(preview.message.endsWith(why));
  assert.deepEqual(preview.schedule_inactive_zones, [], "Dan is open, he just can't carry it");
  await pool.query(`UPDATE driver_zones SET operation_end_date = '2020-01-02' WHERE id = $1`, [m.zones[0]]);
  const closed = (await previewOrderZoneConnectionsForOrder(order.id, sellerOf(m))).schedule_inactive_zones;
  assert.deepEqual(closed.map((z) => [z.zone_id, z.covers]), [[m.zones[0], "pickup"]]);
  await pool.query(`UPDATE driver_zones SET operation_end_date = '2099-12-31' WHERE id = $1`, [m.zones[0]]);
  // Eve carries enough and is close by, so she is asked to come to the pickup.
  assert.equal(search.extension?.driver_name, "Eve Driver");
  assert.ok(search.extension?.message.endsWith(why));

  await carries(m.zones[0], 120);
  const { comparison } = await requestRoutes(order.id, sellerOf(m));
  const route = comparison.routes.find((r) => r.segments.length === 2)!;
  assert.deepEqual(route.segments.map((s) => s.transporter_id), [dan, eve]);
  // 10 × 8 × 6 in is a medium-small package, factor 0.022, and every box counts.
  assert.equal(route.segments[0].package_factor, 0.528);
  assert.equal(comparison.package_dimensions_in, "24 packages of 10 × 8 × 6 in");
  await selectRoute(order.id, route.route_id, m.seller, sellerOf(m));
  const [request] = (await listDriverInbox(dan)).cost_requests;
  assert.deepEqual([request.package_weight_lbs, request.package_dimensions_in], [120, "24 packages of 10 × 8 × 6 in"]);
  for (const s of route.segments) await confirmSegment(s.segment_id, s.transporter_id, driverCtx(s.transporter_id));
  assert.equal((await listTrackedDeliveries(sellerOf(m))).items.find((d) => d.order_id === order.id)?.packages, 24);
});

test("a gap between two zones: the driver before it is asked, then the one after it", { skip: needsDatabase }, async () => {
  const m = await openMarket();
  const [dan, eve] = m.drivers;
  const order = await placeOrder(m, await addListing(m));
  await acceptOrder(order.id, sellerOf(m));
  // The two zones no longer meet.
  await pool.query(`UPDATE zone_connections SET is_active = FALSE`);

  const search = await requestRoutes(order.id, sellerOf(m));
  assert.deepEqual([search.extension?.status, search.extension?.driver_name], ["asked", "Dan Driver"]);
  let requests = await requestsOf(order.id);
  assert.deepEqual([requests[0].driver_id, requests[0].side], [dan, "before"]);
  await respondToExtension(requests[0].id, dan, { accept: false });
  requests = await requestsOf(order.id);
  assert.deepEqual([requests[1].driver_id, requests[1].side], [eve, "after"]);

  await respondToExtension(requests[1].id, eve, { accept: true, extra_fee: 6, extra_minutes: 15 });
  const { comparison } = await requestRoutes(order.id, sellerOf(m));
  const [first, second] = comparison.routes[0].segments;
  assert.deepEqual([first.breakdown?.extension_fee, second.breakdown?.extension_fee], [undefined, 6]);
  assert.equal(second.cost_status, "calculated");
  const activity = await getOrderDriverActivity(order.id, sellerOf(m));
  assert.deepEqual(activity.extensions.map((e) => [e.side, e.status]), [["after", "accepted"], ["before", "declined"]]);
});

test("a driver who sets their own prices is reminded of the extra fee they asked", { skip: needsDatabase }, async () => {
  const m = await openMarket();
  const [dan] = m.drivers;
  await pool.query(`UPDATE driver_zones SET pricing_mode = 'manual' WHERE id = $1`, [m.zones[0]]);
  const orderId = await orderBetween(m, { pickup: WEST_PICKUP });
  await requestRoutes(orderId, sellerOf(m));
  const [request] = await requestsOf(orderId);
  await respondToExtension(request.id, dan, { accept: true, extra_fee: 7 });
  const [quote] = (await listDriverInbox(dan)).cost_requests;
  assert.deepEqual([quote.kind, quote.proposed_fee, quote.extension_fee], ["price", null, 7]);
});
