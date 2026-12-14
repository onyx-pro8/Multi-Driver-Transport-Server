import Stripe from "stripe";
import { PAYMENT_CURRENCY, PAYOUT_COUNTRY } from "../models/payments.model";

/**
 * The only file that talks to Stripe.
 *
 * Keys come from .env and nowhere else. Test keys work straight away; a live
 * key is refused until STRIPE_ALLOW_LIVE=1 is set, so real money can never
 * move by accident. The rest of MDTMS sees the small `StripeGateway` below,
 * which tests replace with a stand-in.
 */

export type StripeMode = "test" | "live";

export interface StripeConfig {
  secretKey: string;
  /** Signing secrets of the two webhook endpoints: this account's events, and connected accounts' events. */
  webhookSecrets: string[];
  mode: StripeMode;
}

export function readStripeConfig(env: NodeJS.ProcessEnv = process.env): {
  config: StripeConfig | null;
  problem: string | null;
} {
  const secretKey = (env.STRIPE_SECRET_KEY ?? "").trim();
  if (!secretKey) return { config: null, problem: "STRIPE_SECRET_KEY is not set in the server's .env" };
  const match = /^(?:sk|rk)_(test|live)_/.exec(secretKey);
  if (!match) {
    return {
      config: null,
      problem: secretKey.startsWith("pk_")
        ? "STRIPE_SECRET_KEY holds a publishable key (pk_). Use the secret key (sk_test_)"
        : "STRIPE_SECRET_KEY is not a Stripe secret key (sk_test_)",
    };
  }
  const mode = match[1] as StripeMode;
  if (mode === "live" && (env.STRIPE_ALLOW_LIVE ?? "").trim() !== "1") {
    return {
      config: null,
      problem: "STRIPE_SECRET_KEY is a live key. Use a test key, or set STRIPE_ALLOW_LIVE=1 when you are ready for real money",
    };
  }
  const webhookSecrets = [env.STRIPE_WEBHOOK_SECRET, env.STRIPE_CONNECT_WEBHOOK_SECRET]
    .map((s) => (s ?? "").trim())
    .filter(Boolean);
  return { config: { secretKey, webhookSecrets, mode }, problem: null };
}

/** Stripe could not do what was asked. */
export class StripeCallError extends Error {
  /**
   * "refused": Stripe said no, so nothing happened. "unknown": the line broke
   * or Stripe had an error, so it may have happened; look before trying again.
   */
  outcome: "refused" | "unknown";
  code: string | null;
  constructor(message: string, outcome: "refused" | "unknown", code: string | null = null) {
    super(message);
    this.outcome = outcome;
    this.code = code;
  }
}

let lastRefusal: { reason: string; at: number } | null = null;

/** Somebody could not go on because Stripe said no. Usually something is not set up at Stripe yet. */
export function rememberRefusal(err: StripeCallError): void {
  lastRefusal = { reason: err.message, at: Date.now() };
}

/** Stripe's reason, for the System Admin, for an hour or until the server restarts. */
export const recentRefusal = (): string | null => (lastRefusal && Date.now() - lastRefusal.at < 3_600_000 ? lastRefusal.reason : null);

/** Stripe is not set up on this server. */
export class StripeNotReadyError extends Error {
  status = 503;
}

export function toStripeCallError(err: unknown): StripeCallError {
  if (err instanceof StripeCallError) return err;
  const e = err as { type?: string; code?: string; message?: string; statusCode?: number };
  const refused = new Set([
    "StripeCardError",
    "StripeInvalidRequestError",
    "StripeAuthenticationError",
    "StripePermissionError",
    "StripeRateLimitError",
  ]);
  const said4xx = typeof e?.statusCode === "number" && e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 409;
  const outcome = e?.type && refused.has(e.type) ? "refused" : said4xx ? "refused" : "unknown";
  // The library puts Stripe's request number in front. The reason is also read by people who cannot use it.
  const reason = String(e?.message ?? "Stripe did not answer").replace(/^\[req_\w+\] /, "");
  return new StripeCallError(reason, outcome, e?.code ?? null);
}

// ---------------------------------------------------------------------------
// What MDTMS needs to know, in its own words
// ---------------------------------------------------------------------------

export interface AccountSnapshot {
  id: string;
  country: string | null;
  details_submitted: boolean;
  /** Money can be sent to this person. */
  transfers_active: boolean;
  /** This person's money can go to their bank. */
  payouts_enabled: boolean;
  /** How many things Stripe is waiting for, and how many it is checking. */
  due_count: number;
  checking_count: number;
  /** When Stripe stops payouts if those things are still missing. */
  due_by: Date | null;
  disabled_reason: string | null;
  bank: { name: string; last4: string } | null;
}

export interface CheckoutSnapshot {
  id: string;
  status: "open" | "complete" | "expired";
  paid: boolean;
  amount_cents: number;
  currency: string;
  payment_intent_id: string | null;
  charge_id: string | null;
  /** Stripe's own fee, once Stripe has worked it out. */
  fee_cents: number | null;
  /** The MDTMS payment this checkout belongs to. */
  payment_id: number | null;
  livemode: boolean;
}

export interface RefundSnapshot {
  id: string;
  status: "pending" | "succeeded" | "failed";
  amount_cents: number;
  failure_reason: string | null;
  charge_id: string | null;
  /** The MDTMS refund it belongs to; null when it was made in Stripe itself. */
  refund_id: number | null;
}

export interface DisputeSnapshot {
  id: string;
  charge_id: string | null;
  amount_cents: number;
  status: string;
  reason: string;
  evidence_due_by: Date | null;
  /** Every movement on the platform's Stripe balance because of this dispute. */
  movements: { id: string; amount_cents: number; fee_cents: number }[];
}

export interface PayoutSnapshot {
  id: string;
  status: "pending" | "in_transit" | "paid" | "failed" | "canceled";
  amount_cents: number;
  arrival_date: Date | null;
  failure_code: string | null;
  failure_message: string | null;
  /** The MDTMS payout it belongs to. */
  payout_id: number | null;
}

export interface BalanceSnapshot {
  available_cents: number;
  pending_cents: number;
}

export interface PlatformSnapshot {
  id: string;
  country: string | null;
  default_currency: string | null;
  charges_enabled: boolean;
  payout_interval: string | null;
}

export interface StripeEventInfo {
  id: string;
  type: string;
  livemode: boolean;
  /** The connected account it happened on; null for the platform itself. */
  account: string | null;
  object_id: string | null;
  created: Date;
}

export interface StripeGateway {
  mode: StripeMode;
  createAccount(input: { user_id: number; email: string; name: string; key: string }): Promise<{ id: string }>;
  getAccount(id: string): Promise<AccountSnapshot>;
  /** Payouts are started by MDTMS only, and Stripe never takes money back from the person's bank. */
  setPayoutRules(id: string): Promise<void>;
  createOnboardingLink(id: string, urls: { return_url: string; refresh_url: string }): Promise<string>;
  createDashboardLink(id: string): Promise<string>;

  createCheckout(input: {
    payment_id: number;
    order_id: number;
    email: string | null;
    lines: { label: string; amount_cents: number }[];
    success_url: string;
    cancel_url: string;
    expires_at: Date;
    key: string;
  }): Promise<{ id: string; url: string }>;
  getCheckout(id: string): Promise<CheckoutSnapshot>;
  expireCheckout(id: string): Promise<void>;

  createTransfer(input: {
    allocation_id: number;
    order_id: number;
    account_id: string;
    charge_id: string;
    amount_cents: number;
    description: string;
    key: string;
  }): Promise<{ id: string }>;
  /** Finds a transfer made earlier for this allocation, for when the answer got lost. */
  findTransfer(input: { order_id: number; allocation_id: number }): Promise<{ id: string } | null>;
  /** Takes money back from a person's Stripe account. Works only while their available balance is large enough. */
  reverseTransfer(input: { transfer_id: string; deduction_id: number; amount_cents: number; key: string }): Promise<{ id: string }>;
  /** Finds a reversal made earlier for this deduction, for when the answer got lost. */
  findReversal(input: { transfer_id: string; deduction_id: number }): Promise<{ id: string } | null>;

  createRefund(input: { charge_id: string; refund_id: number; order_id: number; amount_cents: number; key: string }): Promise<RefundSnapshot>;
  getRefund(id: string): Promise<RefundSnapshot>;
  /** Finds a refund made earlier for this MDTMS refund, for when the answer got lost. */
  findRefund(input: { charge_id: string; refund_id: number }): Promise<RefundSnapshot | null>;
  getDispute(id: string): Promise<DisputeSnapshot>;

  getBalance(accountId: string | null): Promise<BalanceSnapshot>;
  createPayout(input: { account_id: string; payout_id: number; amount_cents: number; key: string }): Promise<PayoutSnapshot>;
  getPayout(accountId: string, id: string): Promise<PayoutSnapshot>;
  findPayout(accountId: string, payoutId: number): Promise<PayoutSnapshot | null>;

  getPlatform(): Promise<PlatformSnapshot>;
  /** Checks the signature and reads the event. Throws when the signature is not Stripe's. */
  readEvent(rawBody: Buffer, signature: string): StripeEventInfo;
}

const CURRENCY = PAYMENT_CURRENCY.toLowerCase();

export const transferGroup = (orderId: number) => `mdtms-order-${orderId}`;

const idOf = (value: string | { id: string } | null | undefined): string | null =>
  value == null ? null : typeof value === "string" ? value : value.id;

const numberOrNull = (value: unknown): number | null => {
  const n = Number(value);
  return value != null && value !== "" && Number.isInteger(n) ? n : null;
};

function readRefund(r: Stripe.Refund): RefundSnapshot {
  const status = r.status === "succeeded" ? "succeeded" : r.status === "failed" || r.status === "canceled" ? "failed" : "pending";
  return {
    id: r.id,
    status,
    amount_cents: r.amount,
    failure_reason: r.failure_reason ?? null,
    charge_id: idOf(r.charge),
    refund_id: numberOrNull(r.metadata?.mdtms_refund_id),
  };
}

function readPayout(p: Stripe.Payout): PayoutSnapshot {
  const known = ["pending", "in_transit", "paid", "failed", "canceled"] as const;
  return {
    id: p.id,
    status: known.find((s) => s === p.status) ?? "pending",
    amount_cents: p.amount,
    arrival_date: p.arrival_date ? new Date(p.arrival_date * 1000) : null,
    failure_code: p.failure_code ?? null,
    failure_message: p.failure_message ?? null,
    payout_id: numberOrNull(p.metadata?.mdtms_payout_id),
  };
}

/**
 * Who adds a webhook at Stripe picks one of two formats, "Snapshot" or "Thin".
 * MDTMS only needs to know what happened to which object, and both say that.
 */
function readMessage(stripe: Stripe, rawBody: Buffer, signature: string, secret: string): StripeEventInfo {
  if (JSON.parse(rawBody.toString("utf8"))?.object === "v2.core.event") {
    const event = stripe.parseEventNotification(rawBody, signature, secret);
    const object = ("related_object" in event ? event.related_object : null) as { id?: unknown } | null;
    return {
      id: event.id,
      type: event.type.replace(/^v1\./, ""),
      livemode: event.livemode,
      account: event.context?.segments.at(-1) ?? null,
      object_id: typeof object?.id === "string" ? object.id : null,
      created: new Date(event.created),
    };
  }
  const event = stripe.webhooks.constructEvent(rawBody, signature, secret);
  const object = event.data.object as { id?: unknown };
  return {
    id: event.id,
    type: event.type,
    livemode: event.livemode,
    account: event.account ?? null,
    object_id: typeof object?.id === "string" ? object.id : null,
    created: new Date(event.created * 1000),
  };
}

/** Stripe's own test server (stripe-mock) for checking requests on this computer. Only with a test key. */
function localApiHost(mode: StripeMode): { host: string; port: string; protocol: "http" } | null {
  const raw = (process.env.STRIPE_LOCAL_API ?? "").trim();
  if (!raw || mode !== "test") return null;
  const url = new URL(raw);
  if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return null;
  return { host: url.hostname, port: url.port || "80", protocol: "http" };
}

export function createStripeGateway(config: StripeConfig): StripeGateway {
  const local = localApiHost(config.mode);
  const stripe = new Stripe(config.secretKey, {
    maxNetworkRetries: local ? 0 : 2,
    timeout: 20_000,
    appInfo: { name: "MDTMS" },
    ...(local ?? {}),
  });

  /** Every call goes through here, so callers only ever see a StripeCallError. */
  const call = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (err) {
      throw toStripeCallError(err);
    }
  };

  return {
    mode: config.mode,

    createAccount: ({ user_id, email, name, key }) =>
      call(async () => {
        const account = await stripe.v2.core.accounts.create(
          {
            contact_email: email,
            display_name: name,
            dashboard: "express",
            identity: { country: PAYOUT_COUNTRY.toLowerCase() },
            configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
            defaults: { currency: CURRENCY, responsibilities: { fees_collector: "application", losses_collector: "application" } },
            metadata: { mdtms_user_id: String(user_id) },
          },
          { idempotencyKey: key }
        );
        return { id: account.id };
      }),

    getAccount: (id) =>
      call(async () => {
        const a = await stripe.accounts.retrieve(id, { expand: ["external_accounts"] });
        const banks = (a.external_accounts?.data ?? []).filter((x): x is Stripe.BankAccount => x.object === "bank_account");
        const bank = banks.find((b) => b.default_for_currency) ?? banks[0] ?? null;
        const r = a.requirements;
        const due = new Set([...(r?.currently_due ?? []), ...(r?.past_due ?? [])]);
        return {
          id: a.id,
          country: a.country ?? null,
          details_submitted: Boolean(a.details_submitted),
          transfers_active: a.capabilities?.transfers === "active",
          payouts_enabled: Boolean(a.payouts_enabled),
          due_count: due.size,
          checking_count: r?.pending_verification?.length ?? 0,
          due_by: r?.current_deadline ? new Date(r.current_deadline * 1000) : null,
          disabled_reason: r?.disabled_reason ?? null,
          bank: bank ? { name: bank.bank_name ?? "Bank account", last4: bank.last4 } : null,
        };
      }),

    setPayoutRules: (id) =>
      call(async () => {
        await stripe.balanceSettings.update(
          { payments: { debit_negative_balances: false, payouts: { schedule: { interval: "manual" } } } },
          { stripeAccount: id }
        );
      }),

    createOnboardingLink: (id, urls) =>
      call(async () => {
        const link = await stripe.v2.core.accountLinks.create({
          account: id,
          use_case: {
            type: "account_onboarding",
            account_onboarding: { collection_options: { fields: "eventually_due" }, ...urls },
          },
        });
        return link.url;
      }),

    createDashboardLink: (id) => call(async () => (await stripe.accounts.createLoginLink(id)).url),

    createCheckout: (input) =>
      call(async () => {
        const tags = { mdtms_payment_id: String(input.payment_id), mdtms_order_id: String(input.order_id) };
        const session = await stripe.checkout.sessions.create(
          {
            mode: "payment",
            // Cards (and Apple Pay / Google Pay, which are cards): the money is certain at once.
            allowed_payment_method_types: ["card"],
            adaptive_pricing: { enabled: false },
            client_reference_id: String(input.order_id),
            ...(input.email ? { customer_email: input.email } : {}),
            line_items: input.lines.map((line) => ({
              quantity: 1,
              price_data: { currency: CURRENCY, unit_amount: line.amount_cents, product_data: { name: line.label } },
            })),
            metadata: tags,
            payment_intent_data: {
              description: `MDTMS order #${input.order_id}`,
              transfer_group: transferGroup(input.order_id),
              metadata: tags,
            },
            success_url: input.success_url,
            cancel_url: input.cancel_url,
            expires_at: Math.floor(input.expires_at.getTime() / 1000),
          },
          { idempotencyKey: input.key }
        );
        if (!session.url) throw new StripeCallError("Stripe did not return a payment page", "unknown");
        return { id: session.id, url: session.url };
      }),

    getCheckout: (id) =>
      call(async () => {
        const s = await stripe.checkout.sessions.retrieve(id, {
          expand: ["payment_intent.latest_charge.balance_transaction"],
        });
        const intent = typeof s.payment_intent === "object" ? s.payment_intent : null;
        const charge = intent && typeof intent.latest_charge === "object" ? intent.latest_charge : null;
        const balance = charge && typeof charge.balance_transaction === "object" ? charge.balance_transaction : null;
        return {
          id: s.id,
          status: s.status === "complete" ? "complete" : s.status === "expired" ? "expired" : "open",
          paid: s.payment_status === "paid",
          amount_cents: s.amount_total ?? 0,
          currency: String(s.currency ?? "").toUpperCase(),
          payment_intent_id: idOf(s.payment_intent),
          charge_id: intent ? idOf(intent.latest_charge) : null,
          fee_cents: balance ? balance.fee : null,
          payment_id: numberOrNull(s.metadata?.mdtms_payment_id),
          livemode: s.livemode,
        };
      }),

    expireCheckout: (id) =>
      call(async () => {
        await stripe.checkout.sessions.expire(id);
      }),

    createTransfer: (input) =>
      call(async () => {
        const transfer = await stripe.transfers.create(
          {
            amount: input.amount_cents,
            currency: CURRENCY,
            destination: input.account_id,
            // Takes the money from this order's own payment, never from somebody else's.
            source_transaction: input.charge_id,
            transfer_group: transferGroup(input.order_id),
            description: input.description,
            metadata: { mdtms_allocation_id: String(input.allocation_id), mdtms_order_id: String(input.order_id) },
          },
          { idempotencyKey: input.key }
        );
        return { id: transfer.id };
      }),

    findTransfer: (input) =>
      call(async () => {
        for await (const t of stripe.transfers.list({ transfer_group: transferGroup(input.order_id), limit: 100 })) {
          if (numberOrNull(t.metadata?.mdtms_allocation_id) === input.allocation_id) return { id: t.id };
        }
        return null;
      }),

    reverseTransfer: (input) =>
      call(async () => {
        const reversal = await stripe.transfers.createReversal(
          input.transfer_id,
          { amount: input.amount_cents, metadata: { mdtms_deduction_id: String(input.deduction_id) } },
          { idempotencyKey: input.key }
        );
        return { id: reversal.id };
      }),

    findReversal: (input) =>
      call(async () => {
        for await (const r of stripe.transfers.listReversals(input.transfer_id, { limit: 100 })) {
          if (numberOrNull(r.metadata?.mdtms_deduction_id) === input.deduction_id) return { id: r.id };
        }
        return null;
      }),

    createRefund: (input) =>
      call(async () =>
        readRefund(
          await stripe.refunds.create(
            {
              charge: input.charge_id,
              amount: input.amount_cents,
              metadata: { mdtms_refund_id: String(input.refund_id), mdtms_order_id: String(input.order_id) },
            },
            { idempotencyKey: input.key }
          )
        )
      ),

    getRefund: (id) => call(async () => readRefund(await stripe.refunds.retrieve(id))),

    findRefund: (input) =>
      call(async () => {
        for await (const r of stripe.refunds.list({ charge: input.charge_id, limit: 100 })) {
          if (numberOrNull(r.metadata?.mdtms_refund_id) === input.refund_id) return readRefund(r);
        }
        return null;
      }),

    getDispute: (id) =>
      call(async () => {
        const d = await stripe.disputes.retrieve(id);
        return {
          id: d.id,
          charge_id: idOf(d.charge),
          amount_cents: d.amount,
          status: String(d.status),
          reason: String(d.reason ?? ""),
          evidence_due_by: d.evidence_details?.due_by ? new Date(d.evidence_details.due_by * 1000) : null,
          movements: (d.balance_transactions ?? []).map((b) => ({ id: b.id, amount_cents: b.amount, fee_cents: b.fee })),
        };
      }),

    getBalance: (accountId) =>
      call(async () => {
        const b = await stripe.balance.retrieve({}, accountId ? { stripeAccount: accountId } : {});
        const sum = (rows: { amount: number; currency: string }[]) =>
          rows.filter((x) => x.currency === CURRENCY).reduce((total, x) => total + x.amount, 0);
        return { available_cents: sum(b.available), pending_cents: sum(b.pending) };
      }),

    createPayout: (input) =>
      call(async () =>
        readPayout(
          await stripe.payouts.create(
            { amount: input.amount_cents, currency: CURRENCY, metadata: { mdtms_payout_id: String(input.payout_id) } },
            { stripeAccount: input.account_id, idempotencyKey: input.key }
          )
        )
      ),

    getPayout: (accountId, id) =>
      call(async () => readPayout(await stripe.payouts.retrieve(id, {}, { stripeAccount: accountId }))),

    findPayout: (accountId, payoutId) =>
      call(async () => {
        let seen = 0;
        for await (const p of stripe.payouts.list({ limit: 100 }, { stripeAccount: accountId })) {
          if (numberOrNull(p.metadata?.mdtms_payout_id) === payoutId) return readPayout(p);
          if (++seen >= 300) break;
        }
        return null;
      }),

    getPlatform: () =>
      call(async () => {
        const a = await stripe.accounts.retrieveCurrent();
        return {
          id: a.id,
          country: a.country ?? null,
          default_currency: a.default_currency ? a.default_currency.toUpperCase() : null,
          charges_enabled: Boolean(a.charges_enabled),
          payout_interval: a.settings?.payouts?.schedule?.interval ?? null,
        };
      }),

    readEvent: (rawBody, signature) => {
      let last: unknown = new Error("No webhook signing secret is set");
      for (const secret of config.webhookSecrets) {
        try {
          return readMessage(stripe, rawBody, signature, secret);
        } catch (err) {
          last = err;
        }
      }
      throw last;
    },
  };
}

// ---------------------------------------------------------------------------

let cached: { key: string; gateway: StripeGateway } | null = null;
let standIn: StripeGateway | null = null;

/** Tests use a stand-in for Stripe. Null puts the real connection back. */
export function setStripeGatewayForTests(gateway: StripeGateway | null): void {
  standIn = gateway;
}

/** The connection, or null when this server has no usable key. */
export function getStripeGateway(): StripeGateway | null {
  if (standIn) return standIn;
  const { config } = readStripeConfig();
  if (!config) return null;
  const key = `${config.secretKey}|${config.webhookSecrets.join("|")}`;
  if (cached?.key !== key) cached = { key, gateway: createStripeGateway(config) };
  return cached.gateway;
}

export function requireStripe(): StripeGateway {
  const gateway = getStripeGateway();
  if (!gateway) throw new StripeNotReadyError("Payments are not set up on this server yet");
  return gateway;
}

/** Test or live data: an account made with a test key means nothing to a live one. */
export function isLiveMode(): boolean {
  return getStripeGateway()?.mode === "live";
}
