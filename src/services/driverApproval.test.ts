import { closeTestDatabase, needsDatabase, openTestDatabase } from "../testing/testDatabase";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ensureSchema, pool } from "../database";
import { toPublicUser } from "../models/user.model";
import { registerSchema } from "../schemas/auth.schema";
import { addListing, driverCtx, findRoute, openMarket, placeOrder, sellerOf } from "../testing/market";
import { addPerson, noticesOf } from "../testing/people";
import { getAdminUserDetail, listUsersForAdmin } from "./admin.service";
import { getUserById, registerUser } from "./auth.service";
import { getDashboardOverview } from "./dashboard.service";
import { reviewDriver } from "./driverApproval.service";
import { setParticipantRoles } from "./participants.service";
import { acceptOrder } from "./productOrder.service";
import { confirmSegment, selectRoute } from "./route_confirmation.service";
import { requestRoutes } from "./sellerOrder.service";

before(openTestDatabase);
after(closeTestDatabase);

const statusOf = async (id: number) => toPublicUser((await getUserById(id))!).driver_status;
const setStatus = (id: number, status: string) =>
  pool.query(`UPDATE driver_approvals SET status = $2 WHERE user_id = $1`, [id, status]);

test("a new driver waits for the System Admin, who is told", { skip: needsDatabase }, async () => {
  const admin = await addPerson(["admin"], { name: "Ada Admin" });
  const { user } = await registerUser(
    registerSchema.parse({
      full_name: "Nia Newdriver",
      role: "driver",
      company_name: "Nia Freight",
      phone: "555-0101",
      address: "2 Test Street",
      lat: 43.65,
      lng: -79.38,
      email: `nia-${process.pid}@example.test`,
      password: "Driver-Pass-123",
    })
  );
  assert.equal(user.driver_status, "pending");
  assert.ok((await noticesOf(admin)).includes("New driver to approve"));

  const waiting = await listUsersForAdmin({ status: "waiting" });
  assert.deepEqual(waiting.items.map((u) => u.id), [user.id]);
  assert.equal(waiting.items[0].driver_approval?.status, "pending");
  const admins = await getDashboardOverview({ userId: admin, role: "admin" });
  assert.equal(admins.tasks.find((t) => t.key === "drivers")?.count, 1);
  const own = await getDashboardOverview({ userId: user.id, role: "driver" });
  assert.equal(own.tasks.find((t) => t.key === "approval")?.title, "Waiting for System Admin approval");
});

test("the System Admin approves a driver, or says why not", { skip: needsDatabase }, async () => {
  const admin = await addPerson(["admin"]);
  const driver = await addPerson(["driver"], { driver: "pending" });

  await assert.rejects(reviewDriver(driver, admin, "reject", " "), /Say why/);
  await reviewDriver(driver, admin, "reject", "No driving licence on file");
  assert.equal(await statusOf(driver), "rejected");
  assert.equal(toPublicUser((await getUserById(driver))!).driver_note, "No driving licence on file");
  assert.ok((await noticesOf(driver)).includes("Your driver account was not approved"));
  await assert.rejects(reviewDriver(driver, admin, "reject", "Again"), /already not approved/);

  await reviewDriver(driver, admin, "approve");
  assert.equal(await statusOf(driver), "approved");
  assert.ok((await noticesOf(driver)).includes("You are approved as a driver"));
  await assert.rejects(reviewDriver(driver, admin, "approve"), /already approved/);
  await assert.rejects(reviewDriver(driver, admin, "reject", "Changed my mind"), /Suspend the account/);

  const detail = await getAdminUserDetail(driver);
  assert.equal(detail.user.driver_approval?.status, "approved");
  assert.deepEqual(detail.log.map((e) => e.action).sort(), ["driver.approve", "driver.reject"]);
  await assert.rejects(reviewDriver(await addPerson(["receiver"]), admin, "approve"), /not a driver/);
});

test("taking the driver role starts the wait once, and the decision stays", { skip: needsDatabase }, async () => {
  const admin = await addPerson(["admin"]);
  const person = await addPerson(["receiver"]);
  await setParticipantRoles(person, ["receiver", "driver"], "driver");
  assert.equal(await statusOf(person), "pending");

  await reviewDriver(person, admin, "approve");
  await setParticipantRoles(person, ["receiver"], "receiver");
  assert.equal(await statusOf(person), null);
  await setParticipantRoles(person, ["receiver", "driver"], "driver");
  assert.equal(await statusOf(person), "approved");
});

test("sellers cannot choose a waiting driver, who cannot accept a delivery either", { skip: needsDatabase }, async () => {
  const m = await openMarket();
  const [, eve] = m.drivers;
  const order = await placeOrder(m, await addListing(m));
  await acceptOrder(order.id, sellerOf(m));

  await setStatus(eve, "pending");
  const found = await requestRoutes(order.id, sellerOf(m)).then(
    (r) => r.comparison.routes,
    () => []
  );
  assert.ok(found.every((r) => r.segments.every((s) => s.transporter_id !== eve)), "the waiting driver is not offered");

  await reviewDriver(eve, m.admin, "approve");
  const route = await findRoute(m, order.id);
  const eveLeg = route.segments.find((s) => s.transporter_id === eve);
  assert.ok(eveLeg, "the approved driver is offered");

  await setStatus(eve, "pending");
  await assert.rejects(selectRoute(order.id, route.route_id, m.seller, sellerOf(m)), /until the System Admin approves/);
  await setStatus(eve, "approved");
  await selectRoute(order.id, route.route_id, m.seller, sellerOf(m));

  await setStatus(eve, "pending");
  await assert.rejects(confirmSegment(eveLeg.segment_id, eve, driverCtx(eve)), /waiting for System Admin approval/);
  await setStatus(eve, "rejected");
  await assert.rejects(confirmSegment(eveLeg.segment_id, eve, driverCtx(eve)), /did not approve/);
  await setStatus(eve, "approved");
  await confirmSegment(eveLeg.segment_id, eve, driverCtx(eve));
});

test("drivers who joined before approval began are approved when it starts", { skip: needsDatabase }, async () => {
  await pool.query(`DROP TABLE driver_approvals`);
  const made = await pool.query(
    `WITH u AS (INSERT INTO users (full_name, email, hashed_password, role, phone, address)
                VALUES ('Old Driver', $1, 'x', 'driver', '', '') RETURNING id)
     INSERT INTO user_roles (user_id, role) SELECT id, 'driver' FROM u RETURNING user_id`,
    [`old-${process.pid}@example.test`]
  );
  const oldDriver = Number(made.rows[0].user_id);
  const buyer = await addPerson(["receiver"]);

  await ensureSchema();
  assert.equal(await statusOf(oldDriver), "approved");
  const rows = await pool.query(`SELECT 1 FROM driver_approvals WHERE user_id = $1`, [buyer]);
  assert.equal(rows.rowCount, 0);

  // Starting again changes nothing: a later driver still waits.
  const later = await addPerson(["receiver"]);
  await setParticipantRoles(later, ["driver"], "driver");
  await ensureSchema();
  assert.equal(await statusOf(later), "pending");
});
