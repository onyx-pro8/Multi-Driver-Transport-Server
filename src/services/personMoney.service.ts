import { pool } from "../database";
import { PAYMENT_CURRENCY, PAYOUT_TIME_ZONE, fromCents, type Weekday } from "../models/payments.model";
import { payeeBalances } from "./ledger.service";
import { REPORT_DAYS, onHoldSql, type HoldKind } from "./orderHold.service";
import { getPaymentSettings } from "./paymentSettings.service";
import { isPayoutActive } from "./payoutAccount.service";
import { RUN_HOUR, listPayouts, payoutView, runDates, type PayoutView } from "./payout.service";
import { getStripeGateway, isLiveMode, type StripeMode } from "./stripeGateway.service";

/**
 * One person's own money from card payments: what they earned on each job,
 * where that money is now, and the payouts to their bank.
 */

export interface MoneyShare {
  id: number;
  order_id: number;
  /** "123-LEG1": the job on the order this is for. */
  task_id: string;
  kind: "goods" | "transport" | "storage";
  label: string;
  /** What the buyer paid for it, what was taken off, and what is left for this person. */
  gross: number;
  deductions: number;
  net: number;
  /** Not certain yet: storage is paid for the hours used, up to this much. */
  up_to: boolean;
  status: "working" | "waiting" | "on_hold" | "available" | "in_payout" | "paid" | "closed";
  /** Why it waits, or why it is less, and what happens next. */
  note: string | null;
  /** When it becomes available, if that is known. */
  available_at: string | null;
  payout_id: number | null;
  created_at: string;
}

export interface PersonMoney {
  mode: StripeMode | null;
  currency: string;
  balances: {
    /** For jobs that are not finished, or finished and waiting to be released. */
    pending: number;
    on_hold: number;
    available: number;
    in_payout: number;
    /** Taken back by the System Admin for a refund, not returned by Stripe yet. */
    returning: number;
    paid: number;
  };
  /** The next day money goes out by itself; null when weekly payouts are off. */
  next_payout_on: string | null;
  /** Finished jobs wait because the person has not registered for payouts. */
  needs_registration: boolean;
  /** The rules as they are now, to show beside the money. `payout_hour` is by the platform's clock. */
  rules: {
    weekly_payouts: boolean;
    payout_weekday: Weekday;
    payout_hour: number;
    minimum_payout: number;
    seller_hold_hours: number;
    service_hold_hours: number;
    storage_limit_hours: number;
    report_days: number;
  };
  /** The latest ones; the statement has them all. */
  shares: MoneyShare[];
  payouts: PayoutView[];
}

interface Row {
  id: number;
  order_id: number;
  task_id: string;
  kind: MoneyShare["kind"];
  label: string;
  amount: number;
  unused: number;
  net: number;
  status: "waiting" | "ready" | "releasing" | "released" | "cancelled";
  eligible_at: Date | null;
  created_at: Date;
  undecided: boolean;
  hold: { kind: HoldKind; reason: string } | null;
  reasons: string[];
  payout: PayoutView | null;
}

const LIST_LENGTH = 100;
const STATEMENT_LENGTH = 10_000;
/** SQL: the order was cancelled after the goods had left, and the System Admin has not decided yet who is still paid. */
const UNDECIDED = `(o.tracking_status = 'CANCELLED' AND p.decided_at IS NULL)`;
/** SQL: this moment is on one of the days from $3 to $4, by the platform's clock. */
const inRange = (column: string) =>
  `${column} >= $3::date::timestamp AT TIME ZONE '${PAYOUT_TIME_ZONE}' AND ${column} < ($4::date + 1)::timestamp AT TIME ZONE '${PAYOUT_TIME_ZONE}'`;

/** Days as "2026-12-31", both included. */
export interface DayRange {
  from: string;
  to: string;
}

async function loadShares(userId: number, range: DayRange | null): Promise<Row[]> {
  const livemode = isLiveMode();
  const [rows, released, payouts] = await Promise.all([
    pool.query(
      `SELECT a.*, ${UNDECIDED} AS undecided, h.kind AS hold_kind, h.reason AS hold_reason,
              (SELECT COALESCE(json_agg(d.reason ORDER BY d.id), '[]') FROM deductions d
               WHERE d.allocation_id = a.id AND d.source <> 'platform' AND d.status <> 'given_up') AS reasons
       FROM earning_allocations a
       JOIN orders o ON o.id = a.order_id
       JOIN card_payments p ON p.id = a.card_payment_id
       LEFT JOIN LATERAL (SELECT x.kind, x.reason FROM order_holds x WHERE x.order_id = a.order_id AND x.lifted_at IS NULL
                          AND (x.allocation_id IS NULL OR x.allocation_id = a.id) ORDER BY x.id LIMIT 1) h ON TRUE
       WHERE a.payee_user_id = $1 AND a.livemode = $2 ${range ? `AND ${inRange("a.created_at")}` : ""}
       ORDER BY a.id DESC LIMIT ${range ? STATEMENT_LENGTH : LIST_LENGTH}`,
      range ? [userId, livemode, range.from, range.to] : [userId, livemode]
    ),
    pool.query(
      `SELECT id, amount_cents - unused_cents - refunded_cents AS net FROM earning_allocations
       WHERE payee_user_id = $1 AND livemode = $2 AND status = 'released' ORDER BY released_at, id`,
      [userId, livemode]
    ),
    pool.query(`SELECT * FROM payouts WHERE user_id = $1 AND livemode = $2 AND status NOT IN ('failed', 'canceled') ORDER BY id`, [userId, livemode]),
  ]);
  const payoutOf = matchPayouts(
    released.rows.map((r) => ({ id: Number(r.id), cents: Number(r.net) })),
    payouts.rows.map((r) => ({ id: Number(r.id), cents: Number(r.amount_cents) }))
  );
  const views = new Map(payouts.rows.map((r) => [Number(r.id), payoutView(r)]));
  return rows.rows.map((r) => ({
    id: Number(r.id), order_id: Number(r.order_id), task_id: String(r.task_id), kind: r.kind, label: String(r.label),
    amount: Number(r.amount_cents), unused: Number(r.unused_cents), net: Number(r.amount_cents) - Number(r.unused_cents) - Number(r.refunded_cents),
    status: r.status, eligible_at: r.eligible_at ? new Date(r.eligible_at) : null, created_at: new Date(r.created_at),
    undecided: Boolean(r.undecided), hold: r.hold_kind ? { kind: r.hold_kind, reason: String(r.hold_reason) } : null, reasons: r.reasons,
    payout: views.get(payoutOf.get(Number(r.id)) ?? 0) ?? null,
  }));
}

/**
 * Which payout carried which share. A payout sends everything that is there, so
 * the money that came first went first. A share split over two payouts belongs
 * to the one that took its last cent.
 */
export function matchPayouts(released: { id: number; cents: number }[], payouts: { id: number; cents: number }[]): Map<number, number> {
  const found = new Map<number, number>();
  let at = 0;
  let room = payouts[0]?.cents ?? 0;
  for (const share of released) {
    if (share.cents <= 0) continue;
    let rest = share.cents;
    while (rest > room) {
      rest -= room;
      at += 1;
      if (at >= payouts.length) return found;
      room = payouts[at].cents;
    }
    room -= rest;
    found.set(share.id, payouts[at].id);
  }
  return found;
}

const COUNTS_WHEN: Record<MoneyShare["kind"], string> = {
  goods: "It counts when the buyer has the goods.",
  transport: "It counts when the next driver, the Pit-Stop or the buyer has the goods.",
  storage: "It counts when the package leaves your storage, for the hours it was there.",
};
const HELD_BECAUSE: Record<HoldKind, string> = {
  buyer: "The buyer reported a problem",
  pitstop: "A Pit-Stop reported a problem with the goods",
  dispute: "The buyer's bank disputes the payment",
  admin: "The System Admin is looking into this order",
  leg: "The order was delivered, but you never marked the goods as with you",
};

function shareView(r: Row, registered: boolean, now: Date): MoneyShare {
  const open = ["waiting", "ready", "releasing"].includes(r.status);
  const status: MoneyShare["status"] =
    r.net === 0 || r.status === "cancelled" ? "closed"
    : open && (r.hold || r.undecided) ? "on_hold"
    : r.status === "waiting" ? "working"
    : open ? "waiting"
    : !r.payout ? "available"
    : r.payout.status === "paid" ? "paid"
    : "in_payout";
  const soon = r.eligible_at != null && r.eligible_at > now;
  const back = r.reasons.map((reason) => reason.replace(/[.\s]+$/, "")).join("; ");
  const note = (): string | null => {
    if (status === "closed") {
      if (back) return `The buyer got it back: ${back}.`;
      return r.kind === "storage" && r.unused === r.amount ? "The storage was not needed." : "The order was cancelled and the buyer got the money back.";
    }
    if (status === "on_hold") {
      const why = !r.hold ? "The order was cancelled on the way" : r.hold.kind === "admin" ? `${HELD_BECAUSE.admin}: ${r.hold.reason}` : HELD_BECAUSE[r.hold.kind];
      return `${why.replace(/[.\s]+$/, "")}. The System Admin decides and may contact you.`;
    }
    if (status === "working") return COUNTS_WHEN[r.kind];
    if (status === "waiting" && !registered) return "Register for payouts to receive it.";
    if (back) return `The buyer got a part back: ${back}.`;
    return status === "waiting" && !soon ? "It is being released now." : null;
  };
  return {
    id: r.id, order_id: r.order_id, task_id: r.task_id, kind: r.kind, label: r.label,
    gross: fromCents(r.amount), deductions: fromCents(r.amount - r.net), net: fromCents(r.net),
    up_to: r.kind === "storage" && r.status === "waiting", status, note: note(),
    available_at: status === "waiting" && registered && soon ? r.eligible_at!.toISOString() : null,
    payout_id: r.payout?.id ?? null, created_at: r.created_at.toISOString(),
  };
}

export async function getPersonMoney(userId: number, now = new Date()): Promise<PersonMoney> {
  const livemode = isLiveMode();
  const [settings, registered, balances, rows, payouts, sums] = await Promise.all([
    getPaymentSettings(),
    isPayoutActive(userId),
    payeeBalances(pool, userId, livemode),
    loadShares(userId, null),
    listPayouts(userId),
    pool.query(
      `SELECT COALESCE(SUM(a.amount_cents - a.unused_cents - a.refunded_cents), 0)::bigint AS held,
              (SELECT COALESCE(SUM(amount_cents), 0) FROM payouts WHERE user_id = $1 AND livemode = $2 AND status = 'paid')::bigint AS paid
       FROM earning_allocations a JOIN orders o ON o.id = a.order_id JOIN card_payments p ON p.id = a.card_payment_id
       WHERE a.payee_user_id = $1 AND a.livemode = $2 AND (${onHoldSql("a")} OR ${UNDECIDED})
         AND (a.status IN ('ready', 'releasing') OR (a.status = 'waiting' AND a.kind <> 'storage'))`,
      [userId, livemode]
    ),
  ]);
  const held = Number(sums.rows[0].held);
  return {
    mode: getStripeGateway()?.mode ?? null,
    currency: PAYMENT_CURRENCY,
    balances: {
      pending: fromCents(balances.pending_cents - held),
      on_hold: fromCents(held),
      available: fromCents(balances.available_cents),
      in_payout: fromCents(balances.in_payout_cents),
      returning: fromCents(balances.returning_cents),
      paid: fromCents(Number(sums.rows[0].paid)),
    },
    next_payout_on: settings.weekly_payouts ? runDates(now, settings.payout_weekday).next : null,
    needs_registration: !registered && rows.some((r) => r.status === "ready"),
    rules: {
      weekly_payouts: settings.weekly_payouts, payout_weekday: settings.payout_weekday, payout_hour: RUN_HOUR,
      minimum_payout: settings.minimum_payout, seller_hold_hours: settings.seller_hold_hours,
      service_hold_hours: settings.service_hold_hours, storage_limit_hours: settings.storage_limit_hours, report_days: REPORT_DAYS,
    },
    shares: rows.map((r) => shareView(r, registered, now)),
    payouts,
  };
}

// ---------------------------------------------------------------------------
// The statement to download
// ---------------------------------------------------------------------------

/** A spreadsheet runs a text that starts with one of these as a formula; a quote in front stops that. */
const asText = (value: string) => (/^[=+\-@\t\r]/.test(value) ? `'${value}` : value);
const cell = (value: string) => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
const dollars = (cents: number) => (cents / 100).toFixed(2);
const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone: PAYOUT_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });

const KINDS: Record<MoneyShare["kind"], string> = { goods: "Goods", transport: "Transport", storage: "Storage" };
const STATUS_WORDS: Record<MoneyShare["status"], string> = {
  working: "Job not finished", waiting: "Waiting for release", on_hold: "On hold", available: "Available",
  in_payout: "On its way to the bank", paid: "Paid to the bank", closed: "Closed",
};

/**
 * Every job and every payout of these days, oldest first, as a file for
 * spreadsheets. Payouts count as minus, and those that did not arrive are left
 * out, so the last column adds up to what is still with MDTMS.
 */
export async function buildStatement(userId: number, range: DayRange): Promise<string> {
  const [registered, shares, payouts] = await Promise.all([
    isPayoutActive(userId),
    loadShares(userId, range),
    pool.query(
      `SELECT * FROM payouts WHERE user_id = $1 AND livemode = $2 AND status NOT IN ('failed', 'canceled') AND ${inRange("created_at")} ORDER BY id LIMIT ${STATEMENT_LENGTH}`,
      [userId, isLiveMode(), range.from, range.to]
    ),
  ]);
  const now = new Date();
  const lines = [
    ...shares.map((r) => {
      const view = shareView(r, registered, now);
      const about = [STATUS_WORDS[view.status], asText(view.note ?? ""), r.payout ? `Payout ${r.payout.id}` : "", r.payout?.reference ?? ""];
      return { at: r.created_at, cells: [String(r.order_id), r.task_id, KINDS[r.kind], asText(r.label), ...about, dollars(r.amount), dollars(r.net - r.amount), dollars(r.net)] };
    }),
    ...payouts.rows.map((p) => {
      const view = payoutView(p);
      const to = view.bank ? `To ${view.bank.name} ending in ${view.bank.last4}` : "To your bank";
      const about = [view.status === "paid" ? STATUS_WORDS.paid : STATUS_WORDS.in_payout, view.note ?? "", `Payout ${view.id}`, view.reference ?? ""];
      return { at: new Date(p.created_at), cells: ["", "", "Payout", to, ...about, "", "", dollars(-Number(p.amount_cents))] };
    }),
  ].sort((a, b) => a.at.getTime() - b.at.getTime());
  const table = [
    ["Date", "Order", "Task", "Type", "Description", "Status", "Note", "Payout", "Payout reference", `Gross (${PAYMENT_CURRENCY})`, "Deductions", "Net"],
    ...lines.map((l) => [dayOf.format(l.at), ...l.cells]),
  ];
  if (getStripeGateway()?.mode === "test") table.unshift(["Test mode: no real money"]);
  // The mark at the start tells Excel that names can have accents.
  return `﻿${table.map((cells) => cells.map(cell).join(",")).join("\r\n")}\r\n`;
}
