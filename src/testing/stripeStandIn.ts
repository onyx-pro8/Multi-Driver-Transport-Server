import http from "node:http";
import type { AddressInfo } from "node:net";
import Stripe from "stripe";

/**
 * A stand-in for Stripe on this computer, for tests and for trying the
 * screens without a Stripe account. It speaks the part of Stripe's API that
 * MDTMS uses and keeps the money straight the way Stripe does: balances,
 * limits, repeat keys, and messages signed like the real ones.
 *
 * Never part of the server: nothing outside tests and local tools loads it.
 */

type Json = Record<string, any>;

export interface StandInAccount {
  id: string;
  email: string;
  name: string;
  country: string;
  details_submitted: boolean;
  transfers: "active" | "inactive" | "pending";
  payouts_enabled: boolean;
  currently_due: string[];
  past_due: string[];
  pending_verification: string[];
  current_deadline: number | null;
  disabled_reason: string | null;
  bank: { bank_name: string; last4: string } | null;
  payout_interval: string;
  available: number;
  pending: number;
  metadata: Json;
}

interface Answer {
  status: number;
  body: Json;
}

class Refuse extends Error {
  constructor(public code: string, message: string, public status = 400, public type = "invalid_request_error") {
    super(message);
  }
}

const PLATFORM_SECRET = "whsec_standin_platform";
const CONNECT_SECRET = "whsec_standin_connect";

/** "a[b][0][c]=1" to nested objects, the way Stripe reads its forms. */
function readForm(text: string): Json {
  const out: Json = {};
  for (const [key, value] of new URLSearchParams(text)) {
    const path = [...key.matchAll(/[^[\]]+/g)].map((m) => m[0]);
    let at: Json = out;
    path.forEach((part, i) => {
      if (i === path.length - 1) at[part] = value;
      else at = at[part] ??= {};
    });
  }
  return out;
}

const list = (data: Json[]) => ({ object: "list", has_more: false, data });
const whole = (value: unknown) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Refuse("parameter_invalid_integer", `Invalid positive integer: ${value}`);
  return n;
};

export class StripeStandIn {
  readonly accounts = new Map<string, StandInAccount>();
  readonly sessions = new Map<string, Json>();
  readonly charges = new Map<string, Json>();
  readonly transfers = new Map<string, Json>();
  readonly refunds = new Map<string, Json>();
  readonly payouts = new Map<string, Json>();
  readonly disputes = new Map<string, Json>();
  /** Every request, in order. */
  calls: { method: string; path: string; account: string | null; key: string | null; body: Json }[] = [];
  /** The platform's own balance, in cents. */
  platform = { available: 0, pending: 0 };
  platformInterval = "manual";

  private waiting: { payload: string; signature: string }[] = [];
  private keys = new Map<string, { body: string; answer: Answer }>();
  private failures: { match: RegExp; after: boolean; status: number; code: string | null }[] = [];
  private server: http.Server | null = null;
  private count = 0;
  private webhookUrl: string | null = null;
  url = "";

  private id(prefix: string): string {
    this.count += 1;
    return `${prefix}_standin${String(this.count).padStart(4, "0")}`;
  }

  async start(options: { port?: number; webhookUrl?: string } = {}): Promise<string> {
    this.webhookUrl = options.webhookUrl ?? null;
    this.server = http.createServer((req, res) => void this.answer(req, res));
    await new Promise<void>((resolve) => this.server!.listen(options.port ?? 0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  /** Points MDTMS at this stand-in. */
  useInThisProcess(): void {
    process.env.STRIPE_SECRET_KEY = "sk_test_standin";
    process.env.STRIPE_WEBHOOK_SECRET = PLATFORM_SECRET;
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET = CONNECT_SECRET;
    process.env.STRIPE_LOCAL_API = this.url;
  }

  /**
   * The next matching request fails. `after`: Stripe did the work but the
   * answer got lost, so only looking it up shows what happened.
   */
  failNext(match: RegExp, options: { after?: boolean; status?: number; code?: string } = {}): void {
    this.failures.push({ match, after: options.after ?? false, status: options.status ?? 500, code: options.code ?? null });
  }

  // ---- what people and banks do ------------------------------------------

  finishRegistration(accountId: string, how: "accepted" | "checking" | "more_needed" = "accepted"): void {
    const a = this.account(accountId);
    a.details_submitted = true;
    a.bank = { bank_name: "ROYAL BANK OF CANADA", last4: "6789" };
    a.currently_due = how === "more_needed" ? ["individual.verification.document"] : [];
    a.pending_verification = how === "checking" ? ["individual.id_number"] : [];
    a.disabled_reason = how === "accepted" ? null : how === "checking" ? "requirements.pending_verification" : "requirements.past_due";
    a.transfers = how === "accepted" ? "active" : "pending";
    a.payouts_enabled = how === "accepted";
    this.emit("account.updated", this.accountJson(a), accountId);
  }

  changeAccount(accountId: string, change: Partial<StandInAccount>): void {
    Object.assign(this.account(accountId), change);
    this.emit("account.updated", this.accountJson(this.account(accountId)), accountId);
  }

  /** The buyer pays on Stripe's page. */
  pay(sessionId: string): string {
    const s = this.session(sessionId);
    if (s.status !== "open") throw new Error(`Session ${sessionId} is ${s.status}`);
    const fee = Math.round(s.amount_total * 0.029) + 30;
    const charge: Json = {
      id: this.id("ch"), object: "charge", amount: s.amount_total, currency: s.currency, refunded: 0, transferred: 0, settled: false,
      fee, transfer_group: s.payment_intent_data?.transfer_group ?? null, metadata: s.payment_intent_data?.metadata ?? {},
      payment_intent: this.id("pi"),
    };
    this.charges.set(charge.id, charge);
    s.status = "complete";
    s.payment_status = "paid";
    s.charge = charge.id;
    this.platform.pending += s.amount_total - fee;
    this.emit("checkout.session.completed", this.sessionJson(s));
    return charge.id;
  }

  /** The bank money of a payment arrives (some days later at the real Stripe). */
  settle(): void {
    this.platform.available += this.platform.pending;
    this.platform.pending = 0;
    for (const c of this.charges.values()) c.settled = true;
    for (const a of this.accounts.values()) {
      a.available += a.pending;
      a.pending = 0;
    }
  }

  finishPayout(payoutId: string, status: "paid" | "failed" | "canceled" = "paid"): void {
    const p = this.payouts.get(payoutId);
    if (!p) throw new Error(`No payout ${payoutId}`);
    const wasOut = p.status !== "failed" && p.status !== "canceled";
    p.status = status;
    const a = this.account(p.account);
    if (status !== "paid" && wasOut) a.available += p.amount;
    if (status === "failed") {
      p.failure_code = "account_closed";
      p.failure_message = "The bank account has been closed";
      // Like Stripe: no more payouts until the person gives another bank account.
      a.payouts_enabled = false;
      a.currently_due = ["external_account"];
      this.emit("account.external_account.updated", { id: `ba_${a.id}`, object: "bank_account" }, a.id);
    }
    this.emit(`payout.${status}`, p, p.account);
  }

  private refund(charge: Json, amount: number, metadata: Json): Json {
    charge.refunded += amount;
    this.platform.available -= amount;
    const r: Json = { id: this.id("re"), object: "refund", charge: charge.id, amount, status: "succeeded", metadata };
    this.refunds.set(r.id, r);
    this.emit("refund.created", r);
    return r;
  }

  /** Somebody gives money back on Stripe's own website. */
  refundByHand(chargeId: string, amount: number): void {
    this.refund(this.charges.get(chargeId)!, amount, {});
  }

  openDispute(chargeId: string, amount?: number): string {
    const c = this.charges.get(chargeId)!;
    const d: Json = {
      id: this.id("du"), object: "dispute", charge: chargeId, amount: amount ?? c.amount, currency: c.currency, status: "needs_response",
      reason: "fraudulent", evidence_details: { due_by: Math.floor(Date.now() / 1000) + 7 * 86400 },
      balance_transactions: [{ id: this.id("txn"), amount: -(amount ?? c.amount), fee: 1500, net: -(amount ?? c.amount) - 1500 }],
    };
    this.disputes.set(d.id, d);
    this.platform.available -= d.amount + 1500;
    this.emit("charge.dispute.created", d);
    return d.id;
  }

  closeDispute(disputeId: string, result: "won" | "lost"): void {
    const d = this.disputes.get(disputeId)!;
    d.status = result;
    if (result === "won") {
      d.balance_transactions.push({ id: this.id("txn"), amount: d.amount, fee: 0, net: d.amount });
      this.platform.available += d.amount;
    }
    this.emit("charge.dispute.closed", d);
  }

  finishRefund(refundId: string, status: "succeeded" | "failed"): void {
    const r = this.refunds.get(refundId)!;
    r.status = status;
    if (status === "failed") {
      r.failure_reason = "lost_or_stolen_card";
      this.charges.get(r.charge)!.refunded -= r.amount;
      this.platform.available += r.amount;
    }
    this.emit(status === "failed" ? "refund.failed" : "refund.updated", r);
  }

  // ---- messages ------------------------------------------------------------

  emit(type: string, object: Json, account: string | null = null): void {
    const payload = JSON.stringify({
      id: this.id("evt"), object: "event", type, livemode: false, created: Math.floor(Date.now() / 1000),
      ...(account ? { account } : {}), data: { object },
    });
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: account ? CONNECT_SECRET : PLATFORM_SECRET });
    if (this.webhookUrl) {
      setTimeout(() => {
        fetch(this.webhookUrl!, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": signature }, body: payload })
          .catch((err) => console.error("[stand-in] message not delivered:", err instanceof Error ? err.message : err));
      }, 300);
    } else {
      this.waiting.push({ payload, signature });
    }
  }

  /** The messages sent since the last call, for tests that deliver them by hand. */
  takeMessages(): { payload: string; signature: string }[] {
    return this.waiting.splice(0);
  }

  // ---- the API ---------------------------------------------------------------

  private account(id: string): StandInAccount {
    const a = this.accounts.get(id);
    if (!a) throw new Refuse("account_invalid", `No such account: ${id}`, 403);
    return a;
  }

  private session(id: string): Json {
    const s = this.sessions.get(id);
    if (!s) throw new Refuse("resource_missing", `No such checkout session: ${id}`, 404);
    return s;
  }

  private accountJson(a: StandInAccount): Json {
    return {
      id: a.id, object: "account", country: a.country, details_submitted: a.details_submitted, payouts_enabled: a.payouts_enabled,
      charges_enabled: false, capabilities: { transfers: a.transfers },
      requirements: {
        currently_due: a.currently_due, past_due: a.past_due, eventually_due: a.currently_due, pending_verification: a.pending_verification,
        current_deadline: a.current_deadline, disabled_reason: a.disabled_reason,
      },
      external_accounts: list(a.bank ? [{ id: `ba_${a.id}`, object: "bank_account", ...a.bank, currency: "cad", default_for_currency: true }] : []),
      settings: { payouts: { schedule: { interval: a.payout_interval } } }, metadata: a.metadata,
    };
  }

  private sessionJson(s: Json): Json {
    const c = s.charge ? this.charges.get(s.charge)! : null;
    return {
      id: s.id, object: "checkout.session", status: s.status, payment_status: s.payment_status, amount_total: s.amount_total, currency: s.currency,
      livemode: false, url: s.status === "open" ? s.url : null, metadata: s.metadata ?? {},
      payment_intent: c
        ? { id: c.payment_intent, object: "payment_intent", latest_charge: { id: c.id, object: "charge", balance_transaction: { id: `txn_${c.id}`, fee: c.fee } } }
        : null,
    };
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let text = "";
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url ?? "/", this.url);
    const method = req.method ?? "GET";
    if (!url.pathname.startsWith("/v1/") && !url.pathname.startsWith("/v2/")) return this.page(method, url, text, res);

    const isJson = String(req.headers["content-type"] ?? "").includes("json");
    const body: Json = method === "GET" ? readForm(url.search.slice(1)) : isJson ? (JSON.parse(text || "{}") as Json) : readForm(text);
    const account = (req.headers["stripe-account"] as string | undefined) ?? null;
    const key = (req.headers["idempotency-key"] as string | undefined) ?? null;
    this.calls.push({ method, path: url.pathname, account, key, body });

    const send = (answer: Answer) => {
      res.writeHead(answer.status, { "content-type": "application/json", "request-id": this.id("req") });
      res.end(JSON.stringify(answer.body));
    };
    const keyed = method === "POST" && key ? `${account ?? ""}|${url.pathname}|${key}` : null;
    const before = keyed ? this.keys.get(keyed) : null;
    if (before) {
      if (before.body === text) return send(before.answer);
      return send({ status: 400, body: { error: { type: "idempotency_error", message: "Keys for idempotent requests can only be used with the same parameters" } } });
    }

    const failAt = this.failures.findIndex((f) => f.match.test(`${method} ${url.pathname}`));
    const failure = failAt >= 0 ? this.failures.splice(failAt, 1)[0] : null;
    const failed = (): Answer => ({
      status: failure!.status,
      body: { error: { type: failure!.status >= 500 ? "api_error" : "invalid_request_error", code: failure!.code ?? undefined, message: "The stand-in was asked to fail" } },
    });

    let answer: Answer;
    let done: Answer | null = null;
    if (failure && !failure.after) answer = failed();
    else {
      try {
        answer = done = { status: 200, body: this.route(method, url.pathname, body, account) };
      } catch (err) {
        if (!(err instanceof Refuse)) {
          console.error("[stand-in]", err);
          answer = { status: 500, body: { error: { type: "api_error", message: String(err) } } };
        } else answer = { status: err.status, body: { error: { type: err.type, code: err.code, message: err.message } } };
      }
      if (failure) answer = failed();
    }
    // Like Stripe: /v1 keeps the first answer for the key, refusals and server errors included. /v2 keeps only what was done.
    const kept = url.pathname.startsWith("/v2/") ? done : answer;
    if (keyed && kept) this.keys.set(keyed, { body: text, answer: kept });
    send(answer);
  }

  private route(method: string, path: string, body: Json, account: string | null): Json {
    const at = (want: string, pattern: RegExp) => (method === want ? pattern.exec(path) : null);
    let m: RegExpExecArray | null;

    if (at("POST", /^\/v2\/core\/accounts$/)) {
      const a: StandInAccount = {
        id: this.id("acct"), email: body.contact_email, name: body.display_name, country: String(body.identity?.country ?? "").toUpperCase(),
        details_submitted: false, transfers: "inactive", payouts_enabled: false, currently_due: ["individual.first_name", "external_account"],
        past_due: [], pending_verification: [], current_deadline: null, disabled_reason: "requirements.past_due", bank: null,
        payout_interval: "daily", available: 0, pending: 0, metadata: body.metadata ?? {},
      };
      this.accounts.set(a.id, a);
      return { id: a.id, object: "v2.core.account" };
    }
    if (at("POST", /^\/v2\/core\/account_links$/)) {
      const a = this.account(body.account);
      const u = body.use_case?.account_onboarding ?? {};
      const q = new URLSearchParams({ return_url: u.return_url, refresh_url: u.refresh_url });
      return { object: "v2.core.account_link", account: a.id, url: `${this.url}/register/${a.id}?${q}` };
    }
    if ((m = at("GET", /^\/v1\/accounts\/([^/]+)$/))) return this.accountJson(this.account(m[1]));
    if (at("GET", /^\/v1\/account$/)) {
      return {
        id: "acct_platform", object: "account", country: "CA", default_currency: "cad", charges_enabled: true,
        settings: { payouts: { schedule: { interval: this.platformInterval } } },
      };
    }
    if ((m = at("POST", /^\/v1\/accounts\/([^/]+)\/login_links$/))) {
      if (!this.account(m[1]).details_submitted) throw new Refuse("account_invalid", "The account has not finished onboarding");
      return { object: "login_link", url: `${this.url}/express/${m[1]}` };
    }
    if (at("POST", /^\/v1\/balance_settings$/)) {
      const a = this.account(account ?? "");
      a.payout_interval = body.payments?.payouts?.schedule?.interval ?? a.payout_interval;
      return { object: "balance_settings" };
    }
    if (at("GET", /^\/v1\/balance$/)) {
      const b = account ? this.account(account) : this.platform;
      return { object: "balance", available: [{ amount: b.available, currency: "cad" }], pending: [{ amount: b.pending, currency: "cad" }] };
    }

    if (at("POST", /^\/v1\/checkout\/sessions$/)) {
      const lines = Object.values(body.line_items ?? {}) as Json[];
      const total = lines.reduce((sum, l) => sum + whole(l.price_data?.unit_amount) * whole(l.quantity), 0);
      if (total < 50) throw new Refuse("amount_too_small", "The amount is below the smallest payment");
      const minutes = (Number(body.expires_at) - Date.now() / 1000) / 60;
      if (minutes < 29.5 || minutes > 24 * 60) throw new Refuse("parameter_invalid", "expires_at must be between 30 minutes and 24 hours from now");
      const id = this.id("cs_test");
      this.sessions.set(id, { ...body, id, status: "open", payment_status: "unpaid", amount_total: total, currency: lines[0].price_data.currency, url: `${this.url}/pay/${id}` });
      return this.sessionJson(this.session(id));
    }
    if ((m = at("GET", /^\/v1\/checkout\/sessions\/([^/]+)$/))) return this.sessionJson(this.session(m[1]));
    if ((m = at("POST", /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/))) {
      const s = this.session(m[1]);
      if (s.status !== "open") throw new Refuse("checkout_session_not_open", `This session is ${s.status}`);
      s.status = "expired";
      this.emit("checkout.session.expired", this.sessionJson(s));
      return this.sessionJson(s);
    }

    if (at("POST", /^\/v1\/transfers$/)) {
      const to = this.account(body.destination);
      if (to.transfers !== "active") throw new Refuse("insufficient_capabilities_for_transfer", "The destination account cannot receive transfers");
      const charge = this.charges.get(body.source_transaction);
      if (!charge) throw new Refuse("resource_missing", `No such charge: ${body.source_transaction}`);
      const amount = whole(body.amount);
      if (charge.transferred + amount > charge.amount) throw new Refuse("transfer_source_balance_insufficient", "More than is left of this payment");
      charge.transferred += amount;
      if (charge.settled) {
        this.platform.available -= amount;
        to.available += amount;
      } else {
        this.platform.pending -= amount;
        to.pending += amount;
      }
      const t: Json = {
        id: this.id("tr"), object: "transfer", amount, amount_reversed: 0, currency: body.currency, destination: to.id, created: Math.floor(Date.now() / 1000),
        source_transaction: charge.id, transfer_group: body.transfer_group ?? null, metadata: body.metadata ?? {}, reversals: [] as Json[],
      };
      this.transfers.set(t.id, t);
      return t;
    }
    if (at("GET", /^\/v1\/transfers$/)) {
      return list(
        [...this.transfers.values()].filter(
          (t) => (!body.destination || t.destination === body.destination) && (!body.transfer_group || t.transfer_group === body.transfer_group)
        )
      );
    }
    if ((m = at("POST", /^\/v1\/transfers\/([^/]+)\/reversals$/))) {
      const t = this.transfers.get(m[1]);
      if (!t) throw new Refuse("resource_missing", `No such transfer: ${m[1]}`, 404);
      const amount = whole(body.amount);
      const from = this.account(t.destination);
      if (amount > t.amount - t.amount_reversed) throw new Refuse("parameter_invalid", "More than is left of this transfer");
      // Only money that has settled can be taken back.
      if (from.available < amount) throw new Refuse("balance_insufficient", "The connected account does not have enough available money");
      from.available -= amount;
      this.platform.available += amount;
      t.amount_reversed += amount;
      const r: Json = { id: this.id("trr"), object: "transfer_reversal", amount, transfer: t.id, metadata: body.metadata ?? {} };
      t.reversals.push(r);
      return r;
    }
    if ((m = at("GET", /^\/v1\/transfers\/([^/]+)\/reversals$/))) return list(this.transfers.get(m[1])?.reversals ?? []);

    if (at("POST", /^\/v1\/refunds$/)) {
      const c = this.charges.get(body.charge);
      if (!c) throw new Refuse("resource_missing", `No such charge: ${body.charge}`);
      if ([...this.disputes.values()].some((d) => d.charge === c.id && d.status !== "won")) throw new Refuse("charge_disputed", "The charge has been charged back");
      const amount = whole(body.amount);
      if (c.refunded + amount > c.amount) throw new Refuse("charge_already_refunded", "More than is left of this payment");
      return this.refund(c, amount, body.metadata ?? {});
    }
    if (at("GET", /^\/v1\/refunds$/)) return list([...this.refunds.values()].filter((r) => !body.charge || r.charge === body.charge));
    if ((m = at("GET", /^\/v1\/refunds\/([^/]+)$/))) return this.refunds.get(m[1]) ?? this.missing("refund", m[1]);
    if ((m = at("GET", /^\/v1\/disputes\/([^/]+)$/))) return this.disputes.get(m[1]) ?? this.missing("dispute", m[1]);

    if (at("POST", /^\/v1\/payouts$/)) {
      const a = this.account(account ?? "");
      const amount = whole(body.amount);
      if (!a.payouts_enabled) throw new Refuse("payouts_not_allowed", "Payouts are not enabled on this account");
      if (a.available < amount) throw new Refuse("balance_insufficient", "You have insufficient available funds");
      a.available -= amount;
      const p: Json = {
        id: this.id("po"), object: "payout", amount, currency: body.currency, status: "pending", account: a.id,
        arrival_date: Math.floor(Date.now() / 1000) + 2 * 86400, failure_code: null, failure_message: null, metadata: body.metadata ?? {},
      };
      this.payouts.set(p.id, p);
      this.emit("payout.created", p, a.id);
      return p;
    }
    if (at("GET", /^\/v1\/payouts$/)) return list([...this.payouts.values()].filter((p) => p.account === account).reverse());
    if ((m = at("GET", /^\/v1\/payouts\/([^/]+)$/))) return this.payouts.get(m[1]) ?? this.missing("payout", m[1]);

    throw new Refuse("url_invalid", `The stand-in does not know ${method} ${path}`, 404);
  }

  private missing(what: string, id: string): never {
    throw new Refuse("resource_missing", `No such ${what}: ${id}`, 404);
  }

  // ---- simple pages in place of Stripe's own ----------------------------------

  private page(method: string, url: URL, text: string, res: http.ServerResponse): void {
    const go = (to: string) => {
      res.writeHead(303, { location: to });
      res.end();
    };
    const show = (title: string, html: string) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:16px/1.5 system-ui;max-width:30rem;margin:3rem auto;padding:0 1rem}button{font:inherit;padding:.6rem 1rem;margin:.3rem .3rem .3rem 0}li{display:flex;justify-content:space-between}</style>
<p><small>Local stand-in for Stripe. No real money.</small></p><h1>${title}</h1>${html}`);
    };
    const button = (name: string, label: string) => `<button name=do value="${name}">${label}</button>`;
    const choice = new URLSearchParams(text).get("do");
    let m: RegExpExecArray | null;
    if ((m = /^\/register\/([^/]+)$/.exec(url.pathname))) {
      if (method === "GET") {
        return show("Register for payouts", `<form method=post>${button("accepted", "Finish")}${button("checking", "Finish, Stripe still checks")}${button("more_needed", "Finish, a document is missing")}${button("leave", "Leave")}</form>`);
      }
      if (choice !== "leave") this.finishRegistration(m[1], choice as "accepted");
      return go(url.searchParams.get("return_url") ?? "/");
    }
    if ((m = /^\/pay\/([^/]+)$/.exec(url.pathname))) {
      const s = this.session(m[1]);
      if (method === "GET") {
        const rows = (Object.values(s.line_items) as Json[])
          .map((l) => `<li><span>${String(l.price_data.product_data.name).replace(/</g, "&lt;")}</span><b>${(l.price_data.unit_amount / 100).toFixed(2)}</b></li>`)
          .join("");
        return show(`Pay CA$${(s.amount_total / 100).toFixed(2)}`, `<ul style="padding:0">${rows}</ul><form method=post>${button("pay", "Pay")}${button("back", "Back")}</form>`);
      }
      if (choice === "pay") {
        this.pay(s.id);
        return go(s.success_url);
      }
      return go(s.cancel_url);
    }
    show("Stripe", `<p>${url.pathname.replace(/</g, "&lt;")}</p>`);
  }
}
