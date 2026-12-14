import { closeTestDatabase, needsDatabase, openTestDatabase } from "../testing/testDatabase";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import express, { type Response } from "express";
import { pool } from "../database";
import { PAYMENT_SETTINGS_DEFAULTS } from "../models/payments.model";
import { sendPaymentError } from "../routes/payouts.routes";
import { stripeWebhookRouter } from "../routes/stripeWebhook.routes";
import { addPerson, noticesOf } from "../testing/people";
import { StripeStandIn } from "../testing/stripeStandIn";
import {
  blockedPayees,
  getPayoutState,
  isPayoutBlocked,
  listPayees,
  openPayoutDashboard,
  payoutBlockedSql,
  payoutStatus,
  recheckPayoutAccounts,
  refreshPayoutAccount,
  registrationDeadline,
  sendPayoutRuleNotices,
  setPayoutExempt,
  startPayoutRegistration,
  withoutRegistration,
} from "./payoutAccount.service";
import { checkStripeConnection, getPaymentSettings, platformFeeCents, updatePaymentSettings } from "./paymentSettings.service";
import { processStripeEvent, receiveStripeEvent, sweepStripeEvents } from "./stripeEvents.service";
import { requireStripe, setStripeGatewayForTests, type AccountSnapshot } from "./stripeGateway.service";

const stripe = new StripeStandIn();
const DAY = 86400_000;

before(async () => {
  await openTestDatabase();
  await stripe.start();
});
after(async () => {
  await stripe.stop();
  await closeTestDatabase();
});

/** Delivers what Stripe sent, the way the webhook address does. */
async function deliver(): Promise<void> {
  for (const m of stripe.takeMessages()) {
    const id = await receiveStripeEvent(Buffer.from(m.payload), m.signature);
    if (id) await processStripeEvent(id);
  }
}

async function accountOf(userId: number): Promise<string> {
  const r = await pool.query(`SELECT stripe_account_id FROM payout_accounts WHERE user_id = $1`, [userId]);
  return String(r.rows[0].stripe_account_id);
}

async function setRuleStart(since: Date): Promise<void> {
  const s = await getPaymentSettings({ fresh: true });
  await pool.query(
    `INSERT INTO system_settings (key, value, updated_at) VALUES ('payment_settings', $1, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [JSON.stringify({ ...s, payouts_required: true, payouts_required_since: since.toISOString() })]
  );
  await getPaymentSettings({ fresh: true });
}

test("an account counts as registered only when Stripe can both receive and pay out its money", () => {
  const base: AccountSnapshot = {
    id: "a", country: "CA", details_submitted: true, transfers_active: true, payouts_enabled: true,
    due_count: 0, checking_count: 0, due_by: null, disabled_reason: null, bank: null,
  };
  assert.equal(payoutStatus(base), "active");
  assert.equal(payoutStatus({ ...base, country: "US" }), "in_review");
  assert.equal(payoutStatus({ ...base, payouts_enabled: false, due_count: 1 }), "incomplete");
  assert.equal(payoutStatus({ ...base, transfers_active: false, checking_count: 1, disabled_reason: "requirements.pending_verification" }), "in_review");
  assert.equal(payoutStatus({ ...base, transfers_active: false, disabled_reason: "rejected.fraud" }), "restricted");
  assert.equal(payoutStatus({ ...base, details_submitted: false, transfers_active: false, payouts_enabled: false }), "incomplete");
});

test("people who were already earning get the days to register, new ones none", () => {
  const since = new Date("2026-12-01T12:00:00Z");
  const s = { ...PAYMENT_SETTINGS_DEFAULTS, payouts_required: true, payouts_required_since: since.toISOString(), grace_days: 14 };
  assert.equal(registrationDeadline(s, new Date("2026-01-01")).toISOString(), "2026-12-15T12:00:00.000Z");
  assert.equal(registrationDeadline(s, new Date("2026-12-02")).toISOString(), since.toISOString());
  assert.equal(registrationDeadline(s, null).toISOString(), since.toISOString());
});

test("the notice names what stops for each role", () => {
  assert.equal(withoutRegistration(["driver"]), "you are not offered deliveries");
  assert.equal(
    withoutRegistration(["sender", "driver", "pitstop"]),
    "you are not offered deliveries, your Pit-Stop storage is not offered and buyers can only pick up your items and pay cash"
  );
});

test("the platform fee is an amount plus a share of the order", () => {
  const s = { ...PAYMENT_SETTINGS_DEFAULTS, platform_fee_fixed: 0.5, platform_fee_percent: 8 };
  assert.equal(platformFeeCents(s, 12000), 1010);
  assert.equal(platformFeeCents(PAYMENT_SETTINGS_DEFAULTS, 12000), 0);
});

test("without Stripe keys nothing can be switched on and nobody is blocked", { skip: needsDatabase }, async () => {
  const driver = await addPerson(["driver"]);
  await assert.rejects(updatePaymentSettings({ payouts_required: true }), /STRIPE_SECRET_KEY/);
  assert.equal(await payoutBlockedSql("u.id"), "FALSE");
  assert.equal(await isPayoutBlocked(driver), false);
  const state = await getPayoutState(driver);
  assert.equal(state.available, false);
  assert.equal(state.blocked, false);
  await assert.rejects(startPayoutRegistration(driver, true), /not set up/);
  assert.deepEqual((await checkStripeConnection()).ready, false);
});

test("registering: terms, Stripe's page, and the state that comes back", { skip: needsDatabase }, async () => {
  stripe.useInThisProcess();
  const driver = await addPerson(["driver"], { name: "Dora Driver" });
  // Nothing is switched on, so the menu stays as it was until the person registers.
  assert.equal((await getPayoutState(driver)).in_menu, false);
  await assert.rejects(startPayoutRegistration(driver, false), /accept the payout terms/);
  const { url } = await startPayoutRegistration(driver, true);
  assert.match(url, /\/register\/acct_/);
  assert.equal(new URL(url).searchParams.get("return_url"), "https://mdtms.example.test/payouts?registration=return");
  // Pressing the button again uses the same Stripe account.
  await startPayoutRegistration(driver, false);
  assert.equal(stripe.accounts.size, 1);

  let state = await refreshPayoutAccount(driver);
  assert.equal(state.status, "incomplete");
  assert.equal(state.in_menu, true);
  assert.equal(stripe.accounts.get(await accountOf(driver))?.payout_interval, "manual");
  await assert.rejects(openPayoutDashboard(driver), /Finish your registration/);

  stripe.finishRegistration(await accountOf(driver), "checking");
  await deliver();
  assert.equal((await getPayoutState(driver)).status, "in_review");
  stripe.finishRegistration(await accountOf(driver));
  await deliver();
  state = await getPayoutState(driver);
  assert.equal(state.status, "active");
  assert.deepEqual(state.bank, { name: "ROYAL BANK OF CANADA", last4: "6789" });
  assert.deepEqual(await noticesOf(driver), ["You are registered for payouts"]);
  assert.match((await openPayoutDashboard(driver)).url, /express/);
});

test("a buyer has nothing to register, and an SZP account comes first", { skip: needsDatabase }, async () => {
  const buyer = await addPerson(["receiver"]);
  await assert.rejects(startPayoutRegistration(buyer, true), /Only sellers, drivers/);
  const seller = await addPerson(["sender"]);
  Object.assign(process.env, { SZP_API_URL: "https://szp.example.test", SZP_CONNECT_URL: "https://szp.example.test/c", SZP_CLIENT_SECRET: "s" });
  try {
    assert.equal((await getPayoutState(seller)).needs_szp, true);
    await assert.rejects(startPayoutRegistration(seller, true), /Safe Zone Patrol/);
  } finally {
    Object.assign(process.env, { SZP_API_URL: "", SZP_CONNECT_URL: "", SZP_CLIENT_SECRET: "" });
  }
});

test("an account is active only once MDTMS controls its payouts", { skip: needsDatabase }, async () => {
  const p = await addPerson(["pitstop"]);
  await startPayoutRegistration(p, true);
  stripe.failNext(/POST \/v1\/balance_settings/);
  stripe.finishRegistration(await accountOf(p));
  await deliver();
  assert.equal((await getPayoutState(p)).status, "in_review");
  await pool.query(`UPDATE payout_accounts SET checked_at = NOW() - INTERVAL '2 days' WHERE user_id = $1`, [p]);
  await recheckPayoutAccounts();
  assert.equal((await getPayoutState(p)).status, "active");
});

test("the rule: days to register, reminder, then blocked until registered", { skip: needsDatabase }, async () => {
  const driver = await addPerson(["driver"]);
  const seller = await addPerson(["sender"]);
  const buyer = await addPerson(["receiver"]);
  await updatePaymentSettings({ payouts_required: true, grace_days: 14 });
  const newcomer = await addPerson(["driver"], { joined: new Date(Date.now() + 1000) });

  // Day one: told, not blocked. Somebody new starts blocked.
  await sendPayoutRuleNotices(new Date(), 500);
  await sendPayoutRuleNotices(new Date(), 500);
  assert.deepEqual(await noticesOf(driver), ["Register for payouts"]);
  assert.deepEqual(await noticesOf(newcomer), ["Register for payouts to start"]);
  assert.deepEqual(await noticesOf(buyer), []);
  assert.deepEqual([...(await blockedPayees([driver, seller, newcomer]))], [newcomer]);
  const early = await getPayoutState(driver);
  assert.equal(early.required, true);
  assert.equal(early.blocked, false);
  assert.ok(early.deadline);
  assert.equal(early.in_menu, true);
  assert.equal((await getPayoutState(buyer)).required, false);
  assert.equal((await getPayoutState(buyer)).in_menu, false);

  // Day 12: one reminder.
  await setRuleStart(new Date(Date.now() - 12 * DAY));
  await sendPayoutRuleNotices(new Date(), 500);
  await sendPayoutRuleNotices(new Date(), 500);
  assert.match((await noticesOf(driver)).at(-1) ?? "", /^Register for payouts before /);

  // Day 15: blocked, told once.
  await setRuleStart(new Date(Date.now() - 15 * DAY));
  await sendPayoutRuleNotices(new Date(), 500);
  await sendPayoutRuleNotices(new Date(), 500);
  assert.equal((await noticesOf(driver)).filter((t) => t === "Register for payouts to keep working").length, 1);
  assert.deepEqual([...(await blockedPayees([driver, seller, newcomer]))].sort(), [driver, seller, newcomer].sort());
  const list = await listPayees({ show: "blocked" });
  assert.ok(list.items.some((x) => x.user_id === seller));
  assert.ok(!list.items.some((x) => x.user_id === buyer));

  // Registering, or the admin's word, lifts it.
  await startPayoutRegistration(driver, true);
  stripe.finishRegistration(await accountOf(driver));
  await deliver();
  assert.equal(await isPayoutBlocked(driver), false);
  await assert.rejects(setPayoutExempt(seller, buyer, true, ""), /Say why/);
  assert.equal((await setPayoutExempt(seller, buyer, true, "Lives in another country")).blocked, false);
  assert.equal(await isPayoutBlocked(seller), false);

  // Stripe closing an account blocks again, with a notice.
  stripe.changeAccount(await accountOf(driver), { payouts_enabled: false, currently_due: ["x"] });
  await deliver();
  assert.equal(await isPayoutBlocked(driver), true);
  assert.equal((await noticesOf(driver)).at(-1), "Your payout registration needs attention");

  await updatePaymentSettings({ payouts_required: false });
  assert.equal(await isPayoutBlocked(driver), false);
});

test("messages from Stripe: wrong signatures refused, repeats ignored, failures tried again", { skip: needsDatabase }, async () => {
  const p = await addPerson(["driver"]);
  await startPayoutRegistration(p, true);
  stripe.finishRegistration(await accountOf(p));
  const [m] = stripe.takeMessages();
  await assert.rejects(receiveStripeEvent(Buffer.from(m.payload.replace("true", "false")), m.signature));
  await assert.rejects(receiveStripeEvent(Buffer.from(m.payload), "t=1,v1=00"));

  const id = await receiveStripeEvent(Buffer.from(m.payload), m.signature);
  assert.ok(id);
  assert.equal(await receiveStripeEvent(Buffer.from(m.payload), m.signature), null);

  stripe.failNext(new RegExp(`GET /v1/accounts/${await accountOf(p)}`));
  await processStripeEvent(id);
  assert.equal((await getPayoutState(p)).status, "incomplete");
  const row = await pool.query(`SELECT status, attempts FROM stripe_events WHERE id = $1`, [id]);
  assert.deepEqual(row.rows[0], { status: "failed", attempts: 1 });
  await pool.query(`UPDATE stripe_events SET try_at = NOW() - INTERVAL '1 second', received_at = NOW() - INTERVAL '2 minutes' WHERE id = $1`, [id]);
  await sweepStripeEvents();
  assert.equal((await getPayoutState(p)).status, "active");
  assert.equal(await processStripeEvent(id), false);
});

test("the webhook address reads the exact bytes, answers at once and refuses strangers", { skip: needsDatabase }, async () => {
  const app = express();
  app.use("/api/stripe", stripeWebhookRouter);
  app.use(express.json());
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const post = (body: string, signature?: string) =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/stripe/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", ...(signature ? { "stripe-signature": signature } : {}) },
      body,
    }).then((r) => r.status);
  try {
    stripe.emit("some.event", { id: "x", text: "é  spaces" });
    const [m] = stripe.takeMessages();
    assert.equal(await post(m.payload), 400);
    assert.equal(await post(`${m.payload} `, m.signature), 400);
    assert.equal(await post(m.payload, m.signature), 200);
    assert.equal(await post(m.payload, m.signature), 200);
    const saved = await pool.query(`SELECT COUNT(*)::int AS n FROM stripe_events WHERE type = 'some.event'`);
    assert.equal(saved.rows[0].n, 1);
    process.env.STRIPE_SECRET_KEY = "";
    assert.equal(await post(m.payload, m.signature), 503);
  } finally {
    stripe.useInThisProcess();
    server.closeAllConnections();
    server.close();
  }
});

test("the admin's check says what is missing", { skip: needsDatabase }, async () => {
  let check = await checkStripeConnection();
  assert.equal(check.ready, true);
  assert.equal(check.mode, "test");
  assert.deepEqual(check.warnings, []);
  stripe.platformInterval = "daily";
  check = await checkStripeConnection();
  assert.match(check.warnings[0], /payouts to manual/);
  stripe.platformInterval = "manual";
  await assert.rejects(updatePaymentSettings({ card_payments: true }), /platform fee/);
  const s = await updatePaymentSettings({ card_payments: true, platform_fee_percent: 8, platform_fee_fixed: 0.5 });
  assert.equal(s.card_payments, true);
  await updatePaymentSettings({ card_payments: false });
});

test("a test key is enough to try payments, but real money needs the webhook secrets", { skip: needsDatabase }, async () => {
  const missing = /webhook secrets are not set/;
  try {
    process.env.STRIPE_WEBHOOK_SECRET = "";
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET = "";
    let check = await checkStripeConnection();
    assert.equal(check.ready, true);
    assert.match(check.warnings[0], missing);
    setStripeGatewayForTests({ ...requireStripe(), mode: "live" });
    check = await checkStripeConnection();
    assert.equal(check.mode, "live");
    assert.equal(check.ready, false);
    assert.ok(check.problems.some((problem) => missing.test(problem)));
  } finally {
    setStripeGatewayForTests(null);
    stripe.useInThisProcess();
  }
});

test("when Stripe refuses something, the admin's check tells why", { skip: needsDatabase }, async () => {
  const person = await addPerson(["driver"]);
  const answered: string[] = [];
  const res = { status: () => res, json: (body: { error: string }) => answered.push(body.error) } as unknown as Response;
  const tryIt = () => startPayoutRegistration(person, true).then(() => answered.push("ok"), (err) => sendPaymentError(res, err, ""));

  stripe.failNext(/accounts/);
  await tryIt();
  assert.deepEqual((await checkStripeConnection()).warnings, []);
  stripe.failNext(/accounts/, { status: 400 });
  await tryIt();
  await tryIt();
  assert.match(answered[0], /did not answer/);
  assert.match(answered[1], /tell the System Admin/);
  assert.equal(answered[2], "ok");
  const check = await checkStripeConnection();
  assert.equal(check.ready, true);
  assert.match(check.warnings[0], /The stand-in was asked to fail$/);
});
