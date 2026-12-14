import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import Stripe from "stripe";
import { cadText, fromCents, toCents } from "../models/payments.model";
import {
  createStripeGateway,
  readStripeConfig,
  StripeCallError,
  type StripeGateway,
} from "./stripeGateway.service";

/** A stand-in for api.stripe.com on this computer: records each request and answers with what the test sets. */
type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };
let seen: Seen[] = [];
let answers: { status: number; body: unknown }[] = [];
let server: http.Server;
let gateway: StripeGateway;

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
      const answer = answers.shift() ?? { status: 200, body: {} };
      res.writeHead(answer.status, { "content-type": "application/json", "request-id": "req_local" });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.STRIPE_LOCAL_API = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  gateway = createStripeGateway({ secretKey: "sk_test_local", webhookSecrets: ["whsec_one", "whsec_two"], mode: "test" });
});

after(() => {
  delete process.env.STRIPE_LOCAL_API;
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  seen = [];
  answers = [];
});

const form = (body: string) => Object.fromEntries(new URLSearchParams(body));

test("only a test key works until live keys are allowed", () => {
  const read = (env: Record<string, string>) => readStripeConfig(env as NodeJS.ProcessEnv);
  assert.equal(read({}).config, null);
  assert.match(read({ STRIPE_SECRET_KEY: "pk_test_abc" }).problem ?? "", /publishable/);
  assert.match(read({ STRIPE_SECRET_KEY: "hello" }).problem ?? "", /not a Stripe secret key/);
  assert.match(read({ STRIPE_SECRET_KEY: "sk_live_abc" }).problem ?? "", /live key/);
  assert.equal(read({ STRIPE_SECRET_KEY: "sk_live_abc", STRIPE_ALLOW_LIVE: "1" }).config?.mode, "live");
  const ok = read({ STRIPE_SECRET_KEY: " sk_test_abc ", STRIPE_WEBHOOK_SECRET: "whsec_a", STRIPE_CONNECT_WEBHOOK_SECRET: "" });
  assert.deepEqual(ok, { config: { secretKey: "sk_test_abc", webhookSecrets: ["whsec_a"], mode: "test" }, problem: null });
});

test("amounts move between dollars and whole cents without drifting", () => {
  assert.equal(toCents(19.99), 1999);
  assert.equal(toCents("1.005"), 101);
  assert.equal(toCents(0.1 + 0.2), 30);
  assert.equal(toCents(null), 0);
  assert.equal(fromCents(1999), 19.99);
  assert.equal(cadText(1234567), "CA$12,345.67");
  assert.equal(cadText(-5), "-CA$0.05");
});

test("a new account is Canadian, can only receive money, and is safe to ask for twice", async () => {
  answers = [{ status: 200, body: { id: "acct_1", object: "v2.core.account" } }];
  assert.deepEqual(await gateway.createAccount({ user_id: 7, email: "d@example.com", name: "Dee", key: "acct-7" }), { id: "acct_1" });
  assert.equal(seen[0].path, "/v2/core/accounts");
  assert.equal(seen[0].headers["idempotency-key"], "acct-7");
  const body = JSON.parse(seen[0].body);
  assert.equal(body.identity.country, "ca");
  assert.equal(body.dashboard, "express");
  assert.deepEqual(Object.keys(body.configuration), ["recipient"]);
  assert.equal(body.configuration.recipient.capabilities.stripe_balance.stripe_transfers.requested, true);
  assert.deepEqual(body.defaults.responsibilities, { fees_collector: "application", losses_collector: "application" });
});

test("an account is read as: can receive money, can be paid out, what is missing, and a masked bank", async () => {
  answers = [
    {
      status: 200,
      body: {
        id: "acct_1",
        object: "account",
        country: "CA",
        details_submitted: true,
        payouts_enabled: true,
        capabilities: { transfers: "active" },
        requirements: { currently_due: ["a", "b"], past_due: ["b"], pending_verification: ["c"], current_deadline: 1_800_000_000, disabled_reason: null },
        external_accounts: {
          data: [
            { object: "bank_account", bank_name: "OLD", last4: "1111", default_for_currency: false },
            { object: "bank_account", bank_name: "RBC", last4: "6789", default_for_currency: true },
          ],
        },
      },
    },
  ];
  const account = await gateway.getAccount("acct_1");
  assert.deepEqual(account.bank, { name: "RBC", last4: "6789" });
  assert.equal(account.transfers_active, true);
  assert.equal(account.payouts_enabled, true);
  assert.equal(account.due_count, 2);
  assert.equal(account.checking_count, 1);
  assert.equal(account.due_by?.getTime(), 1_800_000_000_000);
});

test("only MDTMS starts payouts on a person's account", async () => {
  await gateway.setPayoutRules("acct_1");
  assert.equal(seen[0].path, "/v1/balance_settings");
  assert.equal(seen[0].headers["stripe-account"], "acct_1");
  const body = form(seen[0].body);
  assert.equal(body["payments[payouts][schedule][interval]"], "manual");
  assert.equal(body["payments[debit_negative_balances]"], "false");
});

test("a checkout charges Canadian dollars by card and names the order", async () => {
  answers = [{ status: 200, body: { id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1" } }];
  const out = await gateway.createCheckout({
    payment_id: 5,
    order_id: 42,
    email: "b@example.com",
    lines: [
      { label: "Apples", amount_cents: 8000 },
      { label: "Delivery", amount_cents: 2500 },
    ],
    success_url: "https://m.example/ok",
    cancel_url: "https://m.example/back",
    expires_at: new Date(1_800_000_000_000),
    key: "checkout-5",
  });
  assert.equal(out.id, "cs_1");
  const body = form(seen[0].body);
  assert.equal(body["allowed_payment_method_types[0]"], "card");
  assert.equal(body["adaptive_pricing[enabled]"], "false");
  assert.equal(body["line_items[0][price_data][currency]"], "cad");
  assert.equal(body["line_items[0][price_data][unit_amount]"], "8000");
  assert.equal(body["line_items[1][price_data][product_data][name]"], "Delivery");
  assert.equal(body["payment_intent_data[transfer_group]"], "mdtms-order-42");
  assert.equal(body["payment_intent_data[metadata][mdtms_payment_id]"], "5");
  assert.equal(body.expires_at, "1800000000");
  assert.equal(seen[0].headers["idempotency-key"], "checkout-5");
});

test("a paid checkout shows the charge and Stripe's fee", async () => {
  answers = [
    {
      status: 200,
      body: {
        id: "cs_1",
        status: "complete",
        payment_status: "paid",
        amount_total: 12000,
        currency: "cad",
        livemode: false,
        metadata: { mdtms_payment_id: "5" },
        payment_intent: { id: "pi_1", latest_charge: { id: "ch_1", balance_transaction: { id: "txn_1", fee: 378 } } },
      },
    },
  ];
  assert.deepEqual(await gateway.getCheckout("cs_1"), {
    id: "cs_1",
    status: "complete",
    paid: true,
    amount_cents: 12000,
    currency: "CAD",
    payment_intent_id: "pi_1",
    charge_id: "ch_1",
    fee_cents: 378,
    payment_id: 5,
    livemode: false,
  });
});

test("money sent to a person comes from that order's own payment", async () => {
  answers = [{ status: 200, body: { id: "tr_1" } }];
  await gateway.createTransfer({
    allocation_id: 9, order_id: 42, account_id: "acct_1", charge_id: "ch_1", amount_cents: 700, description: "Leg 2", key: "transfer-9-1",
  });
  const body = form(seen[0].body);
  assert.equal(seen[0].path, "/v1/transfers");
  assert.equal(body.source_transaction, "ch_1");
  assert.equal(body.destination, "acct_1");
  assert.equal(body.amount, "700");
  assert.equal(body.currency, "cad");
  assert.equal(body["metadata[mdtms_allocation_id]"], "9");
});

test("a payout runs on the person's own account and is found again by its MDTMS number", async () => {
  answers = [
    { status: 200, body: { id: "po_1", status: "pending", amount: 5000, arrival_date: 1_800_000_000, metadata: { mdtms_payout_id: "3" } } },
    { status: 200, body: { object: "list", has_more: false, data: [{ id: "po_0", status: "paid", amount: 1, metadata: {} }, { id: "po_1", status: "paid", amount: 5000, metadata: { mdtms_payout_id: "3" } }] } },
  ];
  const payout = await gateway.createPayout({ account_id: "acct_1", payout_id: 3, amount_cents: 5000, key: "payout-3" });
  assert.equal(payout.status, "pending");
  assert.equal(seen[0].headers["stripe-account"], "acct_1");
  assert.equal(seen[0].headers["idempotency-key"], "payout-3");
  const found = await gateway.findPayout("acct_1", 3);
  assert.equal(found?.id, "po_1");
  assert.equal(found?.status, "paid");
});

test("a refusal is told apart from a lost answer", async () => {
  answers = [{ status: 400, body: { error: { type: "invalid_request_error", code: "balance_insufficient", message: "Not enough" } } }];
  await assert.rejects(
    gateway.createPayout({ account_id: "acct_1", payout_id: 1, amount_cents: 1, key: "a" }),
    (err: StripeCallError) => err.outcome === "refused" && err.code === "balance_insufficient" && err.message === "Not enough"
  );
  answers = [{ status: 500, body: { error: { type: "api_error", message: "Oops" } } }];
  await assert.rejects(
    gateway.createPayout({ account_id: "acct_1", payout_id: 1, amount_cents: 1, key: "b" }),
    (err: StripeCallError) => err.outcome === "unknown"
  );
  const gone = createStripeGateway({ secretKey: "sk_test_local", webhookSecrets: [], mode: "test" });
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await assert.rejects(gone.getBalance(null), (err: StripeCallError) => err.outcome === "unknown");
  await new Promise<void>((resolve) => server.listen(Number(new URL(process.env.STRIPE_LOCAL_API!).port), "127.0.0.1", resolve));
});

test("a webhook is believed only with a signature made with one of the two secrets", () => {
  const payload = JSON.stringify({
    id: "evt_1", object: "event", type: "payout.paid", livemode: false, account: "acct_1", created: 1_800_000_000, data: { object: { id: "po_1" } },
  });
  const sign = (secret: string) => Stripe.webhooks.generateTestHeaderString({ payload, secret });
  const expected = {
    id: "evt_1", type: "payout.paid", livemode: false, account: "acct_1", object_id: "po_1", created: new Date(1_800_000_000_000),
  };
  assert.deepEqual(gateway.readEvent(Buffer.from(payload), sign("whsec_one")), expected);
  assert.deepEqual(gateway.readEvent(Buffer.from(payload), sign("whsec_two")), expected);
  assert.throws(() => gateway.readEvent(Buffer.from(payload), sign("whsec_other")));
  assert.throws(() => gateway.readEvent(Buffer.from(payload.replace("po_1", "po_2")), sign("whsec_one")));
  const none = createStripeGateway({ secretKey: "sk_test_local", webhookSecrets: [], mode: "test" });
  assert.throws(() => none.readEvent(Buffer.from(payload), sign("whsec_one")));
});

test("a webhook in Stripe's Thin format says the same", () => {
  const message = {
    id: "evt_test_1", object: "v2.core.event", type: "v1.payout.paid", livemode: false, created: "2027-01-15T08:00:00.000Z", context: "acct_1",
    related_object: { id: "po_1", type: "payout", url: "/v1/payouts/po_1" },
  };
  const read = (value: object, secret = "whsec_two") => {
    const payload = JSON.stringify(value);
    return gateway.readEvent(Buffer.from(payload), Stripe.webhooks.generateTestHeaderString({ payload, secret }));
  };
  const expected = {
    id: "evt_test_1", type: "payout.paid", livemode: false, account: "acct_1", object_id: "po_1", created: new Date("2027-01-15T08:00:00.000Z"),
  };
  assert.deepEqual(read(message), expected);
  assert.throws(() => read(message, "whsec_other"));
  // Our own account has no context, and some messages are about no object.
  const { related_object, ...bare } = message;
  assert.deepEqual(read({ ...bare, context: null }), { ...expected, account: null, object_id: null });
});
