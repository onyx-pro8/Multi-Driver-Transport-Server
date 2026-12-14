import type { PoolClient } from "pg";
import { pool } from "../database";
import { PAYOUT_TIME_ZONE, WEEKDAYS, cadText, fromCents, toCents, type Weekday } from "../models/payments.model";
import { inTransaction, payeeBalances, postLedger, type LedgerLine } from "./ledger.service";
import { listAdminUserIds, notifyUsers } from "./notification.service";
import { getPaymentSettings } from "./paymentSettings.service";
import { PayoutError, dayText, syncPayoutAccount, tellPayee } from "./payoutAccount.service";
import { StripeCallError, getStripeGateway, isLiveMode, requireStripe, type PayoutSnapshot } from "./stripeGateway.service";
import { CODE_MINUTES, checkWithdrawProof, type WithdrawProof } from "./withdrawCheck.service";

/**
 * Money from a person's Stripe account to their bank.
 *
 * It goes out once a week by itself, and whenever the person asks for it.
 * Both work the same way: the amount is set aside in the money record first,
 * then Stripe is asked once. When Stripe's answer gets lost, MDTMS looks the
 * payout up before anything is tried again. Only Stripe's word ends a payout,
 * and a payout that fails puts the money back with the person.
 */

type Db = Pick<PoolClient, "query">;
export type PayoutKind = "weekly" | "withdraw" | "stripe";
type PayoutStatus = "ready" | "sending" | "sent" | "paid" | "failed" | "canceled";

/** The weekly run starts at this hour on the payout day, Toronto time. */
export const RUN_HOUR = 9;
/** Stripe lets money wait on an account for 90 days; after this many it goes out, however little it is. */
const OLD_DAYS = 60;
/** Stripe can still report a paid payout as failed for five working days. */
const LAST_LOOK_DAYS = 8;
const ALERT_AFTER = 3;

// ---------------------------------------------------------------------------
// What people see
// ---------------------------------------------------------------------------

export interface PayoutView {
  id: number;
  /** "stripe": started on Stripe's side, not by MDTMS. */
  kind: PayoutKind;
  amount: number;
  status: "in_progress" | "on_its_way" | "paid" | "failed" | "canceled";
  /** Why it did not arrive, and what to do. */
  note: string | null;
  bank: { name: string; last4: string } | null;
  /** Stripe's number, for questions to the bank. */
  reference: string | null;
  arrives_on: string | null;
  created_at: string;
  done_at: string | null;
}

const BANK_DETAILS = "Your bank does not know this account, or it is closed. Check your bank details on Stripe, then withdraw again.";
const BANK_REFUSES = "Your bank does not take the money on this account. Ask your bank, or give Stripe another account, then withdraw again.";
const FAILURES: Record<string, string> = {
  account_closed: BANK_DETAILS,
  no_account: BANK_DETAILS,
  invalid_account_number: BANK_DETAILS,
  incorrect_account_holder_name: BANK_DETAILS,
  incorrect_account_holder_address: BANK_DETAILS,
  incorrect_account_holder_tax_id: BANK_DETAILS,
  account_frozen: BANK_REFUSES,
  bank_account_restricted: BANK_REFUSES,
  debit_not_authorized: BANK_REFUSES,
  declined: BANK_REFUSES,
  invalid_currency: "This bank account does not take Canadian dollars. Give Stripe another account, then withdraw again.",
  could_not_process: "Your bank could not process it. Try again, or give Stripe another account.",
  insufficient_funds: "The money has not arrived in your Stripe account yet. Try again in a few days.",
  balance_insufficient: "The money has not arrived in your Stripe account yet. Try again in a few days.",
};

/** Why a payout failed and what the person can do, in plain words. */
export const payoutFailureText = (code: string | null): string =>
  (code ? FAILURES[code] : undefined) ?? "Stripe could not send it. The System Admin has been told.";

const VIEW_STATUS: Record<PayoutStatus, PayoutView["status"]> = {
  ready: "in_progress", sending: "in_progress", sent: "on_its_way", paid: "paid", failed: "failed", canceled: "canceled",
};

export function payoutView(row: Record<string, unknown>): PayoutView {
  const status = VIEW_STATUS[row.status as PayoutStatus];
  const at = (value: unknown) => new Date(value as Date).toISOString();
  return {
    id: Number(row.id),
    kind: row.kind as PayoutKind,
    amount: fromCents(Number(row.amount_cents)),
    status,
    note:
      status === "failed" ? `${payoutFailureText((row.failure_code as string | null) ?? null)} The money is with you again.`
      : status === "canceled" ? "It was stopped before it left. The money is with you again."
      : status === "in_progress" && Number(row.failures) > 0 ? "Stripe has not answered yet. MDTMS keeps checking, so do not withdraw it again."
      : null,
    bank: row.bank_last4 ? { name: String(row.bank_name ?? "Bank account"), last4: String(row.bank_last4) } : null,
    reference: row.stripe_payout_id ? String(row.stripe_payout_id) : null,
    arrives_on: status === "on_its_way" && row.arrival_date ? at(row.arrival_date).slice(0, 10) : null,
    created_at: at(row.created_at),
    done_at: row.done_at ? at(row.done_at) : null,
  };
}

export async function listPayouts(userId: number, limit = 50): Promise<PayoutView[]> {
  const result = await pool.query(`SELECT * FROM payouts WHERE user_id = $1 AND livemode = $2 ORDER BY id DESC LIMIT $3`, [userId, isLiveMode(), limit]);
  return result.rows.map(payoutView);
}

async function getPayout(id: number): Promise<PayoutView> {
  return payoutView((await pool.query(`SELECT * FROM payouts WHERE id = $1`, [id])).rows[0]);
}

export interface WithdrawOffer {
  /** What can go to the bank now. */
  amount: number;
  /** Released to the person, but still on its way to their Stripe account. */
  arriving: number;
  minimum: number;
  /** What the person pays for a payout. */
  fee: number;
  bank: { name: string; last4: string } | null;
  /** Why nothing can be withdrawn now; null when it can. */
  reason: string | null;
  /** MDTMS can send a code to the person's Safe Zone Patrol app. */
  szp_linked: boolean;
  /** A code was sent there that still works, so the person can type it without asking again. */
  code_waiting: boolean;
}

function whyNot(available: number, amount: number, minimum: number): string | null {
  if (available <= 0) return "There is no money to withdraw yet.";
  if (amount <= 0) return "Your money is still on its way to your Stripe account. After a buyer pays, that can take up to a week.";
  if (amount >= minimum) return null;
  const some = amount < available ? `Only ${cadText(amount)} of your ${cadText(available)} has arrived so far` : `You have ${cadText(amount)}`;
  return `${some}, and the smallest withdrawal is ${cadText(minimum)}.`;
}

/** What the person would get if they withdrew now. */
export async function getWithdrawOffer(userId: number): Promise<WithdrawOffer> {
  const stripe = requireStripe();
  const [settings, balances, found] = await Promise.all([
    getPaymentSettings(),
    payeeBalances(pool, userId, isLiveMode()),
    pool.query(
      `SELECT u.szp_subject_id, pa.stripe_account_id, pa.status, pa.bank_name, pa.bank_last4,
              EXISTS (SELECT 1 FROM payouts p WHERE p.user_id = u.id AND p.livemode = $2 AND p.status IN ('ready', 'sending')) AS open,
              EXISTS (SELECT 1 FROM withdraw_checks c
                      WHERE c.user_id = u.id AND c.code_hash IS NOT NULL AND c.code_sent_at > NOW() - ($3 || ' minutes')::interval) AS code_waiting
       FROM users u LEFT JOIN payout_accounts pa ON pa.user_id = u.id AND pa.livemode = $2 WHERE u.id = $1`,
      [userId, isLiveMode(), String(CODE_MINUTES)]
    ),
  ]);
  const row = found.rows[0];
  const minimum = toCents(settings.minimum_payout);
  const available = Math.max(balances.available_cents, 0);
  const active = row?.status === "active";
  const atStripe = active && available > 0 ? (await stripe.getBalance(String(row.stripe_account_id))).available_cents : 0;
  const amount = Math.max(Math.min(available, atStripe), 0);
  return {
    amount: fromCents(amount),
    arriving: fromCents(active ? available - amount : 0),
    minimum: fromCents(minimum),
    fee: 0,
    bank: row?.bank_last4 ? { name: String(row.bank_name ?? "Bank account"), last4: String(row.bank_last4) } : null,
    reason: !active ? NOT_REGISTERED : row.open ? STILL_SENDING : whyNot(available, amount, minimum),
    szp_linked: Boolean(row?.szp_subject_id),
    code_waiting: row?.code_waiting === true,
  };
}

const NOT_REGISTERED = "Finish your registration on Stripe first. Then your money can go to your bank.";
const STILL_SENDING = "Your last payout is still being sent. Try again in a few minutes.";

// ---------------------------------------------------------------------------
// Starting a payout
// ---------------------------------------------------------------------------

/** The person sends all the money they can withdraw to their bank. */
export async function withdraw(userId: number, proof: WithdrawProof): Promise<PayoutView> {
  await checkWithdrawProof(userId, proof);
  const id = await reservePayout(userId, "withdraw", null);
  // Whatever happens next is saved with the payout: on its way, failed, or still unknown.
  await sendPayout(id).catch((err) => console.error(`[payouts] payout ${id} not sent:`, err instanceof Error ? err.message : err));
  return getPayout(id);
}

/** Sets the money aside for one payout. Throws a PayoutError that says why there is none. */
async function reservePayout(userId: number, kind: "weekly" | "withdraw", runDate: string | null): Promise<number> {
  const stripe = requireStripe();
  const livemode = isLiveMode();
  const known = await pool.query(`SELECT stripe_account_id FROM payout_accounts WHERE user_id = $1 AND livemode = $2 AND status <> 'closed'`, [userId, livemode]);
  const accountId = known.rows[0]?.stripe_account_id ? String(known.rows[0].stripe_account_id) : null;
  // Stripe is asked again, not our own record: the person may have lost their verification or bank account since.
  if (!accountId || (await syncPayoutAccount(accountId)) !== "active") throw new PayoutError(NOT_REGISTERED, 409);
  const atStripe = (await stripe.getBalance(accountId)).available_cents;
  const settings = await getPaymentSettings();

  return inTransaction(async (client) => {
    // One at a time for each person.
    const account = (await client.query(`SELECT * FROM payout_accounts WHERE user_id = $1 AND livemode = $2 FOR UPDATE`, [userId, livemode])).rows[0];
    if (account?.stripe_account_id !== accountId || account.status !== "active") throw new PayoutError(NOT_REGISTERED, 409);
    const open = await client.query(`SELECT 1 FROM payouts WHERE user_id = $1 AND livemode = $2 AND status IN ('ready', 'sending')`, [userId, livemode]);
    if (open.rows[0]) throw new PayoutError(STILL_SENDING, 409);

    const available = (await payeeBalances(client, userId, livemode)).available_cents;
    const amount = Math.min(available, atStripe);
    const waited = kind === "weekly" && amount > 0 && (await hasOldMoney(client, userId, livemode));
    const reason = whyNot(available, amount, toCents(settings.minimum_payout));
    if (!waited && reason) throw new PayoutError(reason, 409);
    if (!waited && kind === "weekly" && !settings.weekly_payouts) throw new PayoutError("Weekly payouts are switched off", 409);

    const saved = await client.query(
      `INSERT INTO payouts (user_id, livemode, kind, run_date, account_id, bank_name, bank_last4, amount_cents)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8) RETURNING id`,
      [userId, livemode, kind, runDate, accountId, account.bank_name, account.bank_last4, amount]
    );
    const id = Number(saved.rows[0].id);
    await moveMoney(client, { id, user_id: userId, livemode, amount_cents: amount, step: 1 }, null, "ready");
    return id;
  });
}

/** Money that came in first goes out first: is some of what is left older than Stripe likes? */
async function hasOldMoney(db: Db, userId: number, livemode: boolean): Promise<boolean> {
  const result = await db.query(
    `WITH moves AS (
       SELECT t.id, t.created_at, e.amount_cents FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
       WHERE e.user_id = $1 AND e.account = 'payee_available' AND t.livemode = $2
     ), came AS (SELECT created_at, SUM(-amount_cents) OVER (ORDER BY id) AS total FROM moves WHERE amount_cents < 0)
     SELECT MIN(created_at) < NOW() - ($3 || ' days')::interval AS old FROM came
     WHERE total > (SELECT COALESCE(SUM(amount_cents), 0) FROM moves WHERE amount_cents > 0)`,
    [userId, livemode, String(OLD_DAYS)]
  );
  return Boolean(result.rows[0]?.old);
}

/** Where the money of a payout is in the record: with the person, set aside, or gone from their Stripe account. */
const placeOf = (status: PayoutStatus | null): LedgerLine["account"] =>
  status == null || status === "failed" || status === "canceled" ? "payee_available" : status === "paid" ? "connected_balance" : "payee_in_payout";

async function moveMoney(
  db: Db,
  payout: { id: number; user_id: number; livemode: boolean; amount_cents: number; step: number },
  was: PayoutStatus | null,
  next: PayoutStatus
): Promise<void> {
  const [from, to] = [placeOf(was), placeOf(next)];
  if (from === to) return;
  const line = (account: LedgerLine["account"], amount_cents: number): LedgerLine =>
    account === "connected_balance" ? { account, amount_cents } : { account, user_id: payout.user_id, amount_cents };
  await postLedger(db, {
    reference: `payout:${payout.id}:${payout.step}`, kind: next === "ready" || next === "sent" ? "payout" : `payout_${next}`, livemode: payout.livemode,
    lines: [line(from, payout.amount_cents), line(to, -payout.amount_cents)],
  });
}

// ---------------------------------------------------------------------------
// Sending it, and what becomes of it
// ---------------------------------------------------------------------------

/** Asks Stripe to send one payout that is set aside. Returns false when there is nothing to do now. */
export async function sendPayout(id: number): Promise<boolean> {
  const stripe = requireStripe();
  // "sending" for more than ten minutes: the server stopped, or Stripe's answer got lost.
  const claimed = await pool.query(
    `WITH due AS (
       SELECT id, status AS was FROM payouts WHERE id = $1 AND livemode = $2 AND status IN ('ready', 'sending') AND try_at <= NOW() FOR UPDATE
     )
     UPDATE payouts p SET status = 'sending', try_at = NOW() + INTERVAL '10 minutes', updated_at = NOW()
     FROM due WHERE p.id = due.id RETURNING p.*, due.was`,
    [id, isLiveMode()]
  );
  const row = claimed.rows[0];
  if (!row) return false;
  const accountId = String(row.account_id);
  const amount = Number(row.amount_cents);
  let attempt = Number(row.attempt);
  try {
    let sent: PayoutSnapshot | null = null;
    if (row.was === "sending") {
      sent = await stripe.findPayout(accountId, id);
      // It never arrived. A new key, because the old one may repeat the lost answer.
      if (!sent) {
        attempt += 1;
        await pool.query(`UPDATE payouts SET attempt = $2 WHERE id = $1`, [id, attempt]);
      }
    }
    sent ??= await stripe.createPayout({ account_id: accountId, payout_id: id, amount_cents: amount, key: `mdtms-payout-${id}-${attempt}` });
    await recordPayout(id, sent);
    return true;
  } catch (err) {
    if (err instanceof StripeCallError && err.outcome === "refused") {
      // Refused, or already done under an earlier try. Only a clear "no such payout" gives the money back.
      const earlier = await stripe.findPayout(accountId, id).catch(() => undefined);
      if (earlier) {
        await recordPayout(id, earlier);
        return true;
      }
      if (earlier === null) {
        await recordPayout(id, { id: null, status: "failed", failure_code: err.code, failure_message: err.message, arrival_date: null });
        throw err;
      }
    }
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    const failed = await pool.query(`UPDATE payouts SET failures = failures + 1, error = $2, updated_at = NOW() WHERE id = $1 RETURNING failures`, [id, message]);
    if (Number(failed.rows[0]?.failures) === ALERT_AFTER) {
      await alertAdminsAbout(id, `Payout #${id} needs a look`, `MDTMS cannot find out from Stripe whether ${cadText(amount)} was sent: ${message}`);
    }
    throw err;
  }
}

type PayoutResult = Pick<PayoutSnapshot, "status" | "failure_code" | "failure_message" | "arrival_date"> & { id: string | null };

/** Saves what Stripe says about a payout and moves the money in the record. */
async function recordPayout(id: number, result: PayoutResult): Promise<void> {
  const changed = await inTransaction(async (client) => {
    const row = (await client.query(`SELECT * FROM payouts WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    const was = String(row.status) as PayoutStatus;
    const next: PayoutStatus = result.status === "pending" || result.status === "in_transit" ? "sent" : result.status;
    const over = next !== "sent";
    // An answer that took long can be older than what is saved already.
    if (!over && ["paid", "failed", "canceled"].includes(was) && row.stripe_payout_id === result.id) return null;
    const step = Number(row.steps) + 1;
    await client.query(
      `UPDATE payouts SET status = $2, steps = $3, stripe_payout_id = COALESCE($4, stripe_payout_id), arrival_date = COALESCE($5, arrival_date),
              failure_code = $6, error = $7, updated_at = NOW(), done_at = CASE WHEN $8 THEN CASE WHEN status = $2 THEN done_at ELSE NOW() END END,
              try_at = CASE WHEN status = $2 AND stripe_payout_id IS NOT NULL THEN try_at
                            WHEN $2 = 'sent' THEN NOW() + INTERVAL '1 day'
                            WHEN $2 = 'paid' THEN NOW() + ($9 || ' days')::interval END
       WHERE id = $1`,
      [id, next, step, result.id, result.arrival_date, next === "failed" ? result.failure_code : null, next === "failed" ? (result.failure_message?.slice(0, 500) ?? null) : null, over, String(LAST_LOOK_DAYS)]
    );
    if (was === next) return null;
    const payout = { id, user_id: Number(row.user_id), livemode: Boolean(row.livemode), amount_cents: Number(row.amount_cents), step };
    await moveMoney(client, payout, was, next);
    return { was, next, ...payout, last4: row.bank_last4 ? String(row.bank_last4) : null };
  });
  if (!changed) return;
  const amount = cadText(changed.amount_cents);
  const bank = changed.last4 ? `your bank account ending in ${changed.last4}` : "your bank";
  const tell = (title: string, body: string) => notifyUsers({ user_ids: [changed.user_id], type: "payment", title, body, link: "/payouts" });
  if (changed.next === "sent") {
    await tell(`${amount} is on its way to your bank`, `It goes to ${bank}${result.arrival_date ? ` and should arrive around ${bankDayText(result.arrival_date)}` : ""}.`);
  } else if (changed.next === "paid") {
    await tell(`${amount} was paid to your bank`, `It went to ${bank}. Ask your bank if you do not see it yet.`);
  } else if (changed.next === "canceled") {
    await tell(`The payout of ${amount} was stopped`, "The money is with you again on your payouts page.");
  } else {
    await tellPayee(changed.user_id, `${amount} did not reach your bank`, `${payoutFailureText(result.failure_code)} The money is with you again on your payouts page.`);
    if (!result.failure_code || !FAILURES[result.failure_code]) {
      await alertAdminsAbout(id, `Payout #${id} failed`, `Stripe could not send ${amount}: ${result.failure_message ?? result.failure_code ?? "no reason given"}`);
    }
  }
}

/** Stripe gives the day of arrival as midnight in UTC. */
const bankDayText = (date: Date) => dayText(new Date(date.getTime() + 12 * 3600_000));

async function alertAdminsAbout(payoutId: number, title: string, body: string): Promise<void> {
  const owner = await pool.query(`SELECT u.full_name FROM payouts p JOIN users u ON u.id = p.user_id WHERE p.id = $1`, [payoutId]);
  await notifyUsers({ user_ids: await listAdminUserIds(), type: "payment", title, body: `${owner.rows[0]?.full_name ?? "Somebody"}. ${body}`, link: "/admin/payments" });
}

/** Stripe changed a payout on somebody's account. One that MDTMS did not start is written down too. */
export async function syncPayout(accountId: string, stripePayoutId: string): Promise<void> {
  const livemode = isLiveMode();
  const owner = await pool.query(
    `SELECT user_id, bank_name, bank_last4 FROM payout_accounts WHERE stripe_account_id = $1 AND livemode = $2
     UNION ALL SELECT user_id, bank_name, bank_last4 FROM payouts WHERE account_id = $1 AND livemode = $2 LIMIT 1`,
    [accountId, livemode]
  );
  if (!owner.rows[0]) return;
  const now = await requireStripe().getPayout(accountId, stripePayoutId);
  if (now.amount_cents <= 0) return;
  const findId = async () =>
    (
      await pool.query(
        `SELECT id FROM payouts WHERE account_id = $1 AND livemode = $2 AND (stripe_payout_id = $3 OR (id = $4 AND stripe_payout_id IS NULL))
         ORDER BY stripe_payout_id NULLS LAST LIMIT 1`,
        [accountId, livemode, stripePayoutId, now.payout_id]
      )
    ).rows[0]?.id;
  let id = await findId();
  if (id == null) {
    const { user_id, bank_name, bank_last4 } = owner.rows[0];
    id = await inTransaction(async (client) => {
      const saved = await client.query(
        `INSERT INTO payouts (user_id, livemode, kind, account_id, bank_name, bank_last4, amount_cents, status, stripe_payout_id, arrival_date, try_at)
         VALUES ($1, $2, 'stripe', $3, $4, $5, $6, 'sent', $7, $8, NOW() + INTERVAL '1 day') ON CONFLICT (stripe_payout_id) DO NOTHING RETURNING id`,
        [user_id, livemode, accountId, bank_name, bank_last4, now.amount_cents, now.id, now.arrival_date]
      );
      const added = saved.rows[0]?.id;
      if (added != null) {
        await moveMoney(client, { id: Number(added), user_id: Number(user_id), livemode, amount_cents: now.amount_cents, step: 1 }, null, "sent");
      }
      return added;
    });
    id ??= await findId();
  }
  await recordPayout(Number(id), now);
}

// ---------------------------------------------------------------------------
// The weekly run
// ---------------------------------------------------------------------------

/** The last payout day that has started (at RUN_HOUR in Toronto) and the next one, as dates. */
export function runDates(now: Date, weekday: Weekday): { last: string; next: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: PAYOUT_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  const today = new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00Z`);
  let ago = (today.getUTCDay() - WEEKDAYS.indexOf(weekday) + 7) % 7;
  if (ago === 0 && Number(parts.hour) < RUN_HOUR) ago = 7;
  const inDays = (days: number) => new Date(today.getTime() + days * 86_400_000).toISOString().slice(0, 10);
  return { last: inDays(-ago), next: inDays(7 - ago) };
}

/** Sends everybody's available money to their bank, some people at a time. A server that slept on the day itself catches up. */
export async function runWeeklyPayouts(now = new Date(), limit = 20): Promise<void> {
  const { payout_weekday } = await getPaymentSettings();
  const { last: date } = runDates(now, payout_weekday);
  const livemode = isLiveMode();
  const run = await pool.query(
    `SELECT finished_at, started_at < NOW() - INTERVAL '1 day' AS stale FROM payout_runs WHERE run_date = $1::date AND livemode = $2`,
    [date, livemode]
  );
  if (run.rows[0]?.finished_at) return;
  if (!run.rows[0]) await pool.query(`INSERT INTO payout_runs (run_date, livemode) VALUES ($1::date, $2) ON CONFLICT DO NOTHING`, [date, livemode]);

  const people = await pool.query(
    `SELECT pa.user_id FROM payout_accounts pa
     JOIN (SELECT e.user_id FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
           WHERE e.account = 'payee_available' AND t.livemode = $1 GROUP BY e.user_id HAVING SUM(e.amount_cents) < 0) owed ON owed.user_id = pa.user_id
     WHERE pa.livemode = $1 AND pa.status = 'active' AND (pa.last_run IS NULL OR pa.last_run < $2::date)
     ORDER BY pa.user_id LIMIT $3`,
    [livemode, date, limit]
  );
  let unreachable = 0;
  for (const row of people.rows) {
    const userId = Number(row.user_id);
    try {
      const id = await reservePayout(userId, "weekly", date);
      await sendPayout(id).catch((err) => console.error(`[payouts] payout ${id} not sent:`, err instanceof Error ? err.message : err));
    } catch (err) {
      // "Not enough yet" is no problem; next week there may be more.
      if (!(err instanceof PayoutError)) console.error(`[payouts] weekly payout for user ${userId}:`, err instanceof Error ? err.message : err);
      if (err instanceof StripeCallError && err.outcome === "unknown") {
        unreachable += 1;
        if (unreachable >= 3) return;
        continue;
      }
    }
    await pool.query(`UPDATE payout_accounts SET last_run = $3::date WHERE user_id = $1 AND livemode = $2`, [userId, livemode, date]);
  }
  if ((people.rows.length < limit && unreachable === 0) || run.rows[0]?.stale) {
    await pool.query(`UPDATE payout_runs SET finished_at = NOW() WHERE run_date = $1::date AND livemode = $2`, [date, livemode]);
  }
}

/** The payout day changes: the first payouts are on the next such day. Without this, the day that has just passed would be made up for at once. */
export async function startWithNextPayoutDay(weekday: Weekday, now = new Date()): Promise<void> {
  await pool.query(`INSERT INTO payout_runs (run_date, livemode, finished_at) VALUES ($1::date, $2, NOW()) ON CONFLICT DO NOTHING`, [
    runDates(now, weekday).last,
    isLiveMode(),
  ]);
}

/** Payouts still to send, payouts whose end never arrived, and the weekly run. */
export async function sweepPayouts(limit = 20): Promise<void> {
  if (!getStripeGateway()) return;
  const due = await pool.query(
    `SELECT id FROM payouts WHERE livemode = $1 AND status IN ('ready', 'sending') AND try_at <= NOW() ORDER BY try_at LIMIT $2`,
    [isLiveMode(), limit]
  );
  for (const row of due.rows) {
    await sendPayout(Number(row.id)).catch((err) => console.error(`[payouts] payout ${row.id} not sent:`, err instanceof Error ? err.message : err));
  }
  // Every day while it is on its way, and once more some days after it was paid.
  const quiet = await pool.query(
    `UPDATE payouts SET try_at = CASE WHEN status = 'sent' THEN NOW() + INTERVAL '1 day' END
     WHERE id IN (SELECT id FROM payouts WHERE livemode = $1 AND status IN ('sent', 'paid') AND try_at <= NOW() ORDER BY try_at LIMIT $2)
     RETURNING id, account_id, stripe_payout_id`,
    [isLiveMode(), limit]
  );
  for (const row of quiet.rows) {
    await syncPayout(String(row.account_id), String(row.stripe_payout_id)).catch((err) =>
      console.error(`[payouts] check of payout ${row.id} failed:`, err instanceof Error ? err.message : err)
    );
  }
  await runWeeklyPayouts();
}
