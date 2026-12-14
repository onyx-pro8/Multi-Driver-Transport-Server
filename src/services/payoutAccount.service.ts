import crypto from "crypto";
import { pool } from "../database";
import {
  PAYEE_ROLES,
  PAYOUT_COUNTRY,
  PAYOUT_TERMS_VERSION,
  PAYOUT_TIME_ZONE,
  type PayeeRole,
  type PaymentSettings,
} from "../models/payments.model";
import { logAdminAction } from "./adminAudit.service";
import { notifyUsers } from "./notification.service";
import { getPaymentSettings, publicSiteUrl } from "./paymentSettings.service";
import {
  getStripeGateway,
  isLiveMode,
  requireStripe,
  type AccountSnapshot,
  type StripeMode,
} from "./stripeGateway.service";
import { getSzpConfig } from "./szpAuth.service";
import { sendSzpNotice } from "./szpNotice.service";

/**
 * Registration for payouts. Sellers, drivers and Pit-Stop providers give their
 * identity and bank account to Stripe on Stripe's own pages; MDTMS only keeps
 * the account number and whether Stripe is satisfied.
 *
 * While the admin's rule is on, somebody who has not finished cannot take MDTMS
 * work: drivers and Pit-Stops are not offered, and sellers sell for pick-up
 * with cash only. Jobs that were already accepted can be finished.
 */

export type PayoutStatus = "incomplete" | "in_review" | "active" | "restricted" | "closed";

export class PayoutError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const DAY_MS = 24 * 3600 * 1000;
const REMINDER_DAYS = 3;
const PAYEE_ROLES_SQL = PAYEE_ROLES.map((r) => `'${r}'`).join(", ");

export function payoutStatus(a: AccountSnapshot): PayoutStatus {
  if (a.transfers_active && a.payouts_enabled && a.country === PAYOUT_COUNTRY) return "active";
  const reason = a.disabled_reason ?? "";
  if (reason.startsWith("rejected") || reason === "listed" || reason === "platform_paused") return "restricted";
  if (!a.details_submitted || a.due_count > 0) return "incomplete";
  return "in_review";
}

// ---------------------------------------------------------------------------
// The rule: who has to register, and by when
// ---------------------------------------------------------------------------

/** The rule counts only while this server can actually register people. */
export function ruleIsOn(s: PaymentSettings): boolean {
  return s.payouts_required && s.payouts_required_since != null && getStripeGateway() != null;
}

/** The day existing people must have registered by. */
export function graceEnd(s: PaymentSettings): Date {
  return new Date(new Date(s.payouts_required_since!).getTime() + s.grace_days * DAY_MS);
}

/** People who started earning after the rule was switched on register first; the others get the grace days. */
export function registrationDeadline(s: PaymentSettings, payeeSince: Date | null): Date {
  const since = new Date(s.payouts_required_since!);
  return payeeSince == null || payeeSince > since ? since : graceEnd(s);
}

/**
 * SQL that is true when this person may not take MDTMS work yet. `userRef` is
 * a column or a parameter such as `u.id` or `$1`, never text from a request.
 * Plain "FALSE" while the rule is off, so nothing changes for anybody. An
 * account that gave up its earning roles counts as new, so dropping the role
 * is no way around the rule.
 */
export async function payoutBlockedSql(userRef: string): Promise<string> {
  const s = await getPaymentSettings();
  if (!ruleIsOn(s)) return "FALSE";
  const since = new Date(s.payouts_required_since!).toISOString();
  return `EXISTS (
    SELECT 1 FROM users pu
    WHERE pu.id = ${userRef} AND NOT pu.payout_exempt
      AND (NOW() >= '${graceEnd(s).toISOString()}'::timestamptz
           OR COALESCE((SELECT MIN(pr.created_at) FROM user_roles pr
                        WHERE pr.user_id = pu.id AND pr.role IN (${PAYEE_ROLES_SQL})), NOW()) > '${since}'::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM payout_accounts pa
                      WHERE pa.user_id = pu.id AND pa.livemode = ${isLiveMode() ? "TRUE" : "FALSE"} AND pa.status = 'active'))`;
}

/** SQL that is true when Stripe can send this person money. `userRef` as above. */
export function payoutActiveSql(userRef: string): string {
  if (!getStripeGateway()) return "FALSE";
  return `EXISTS (SELECT 1 FROM payout_accounts pa
                  WHERE pa.user_id = ${userRef} AND pa.livemode = ${isLiveMode() ? "TRUE" : "FALSE"} AND pa.status = 'active')`;
}

/** Which of these people may not take MDTMS work yet. */
export async function blockedPayees(userIds: number[]): Promise<Set<number>> {
  const ids = [...new Set(userIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return new Set();
  const sql = await payoutBlockedSql("x.id");
  if (sql === "FALSE") return new Set();
  const result = await pool.query(`SELECT x.id FROM unnest($1::int[]) AS x(id) WHERE ${sql}`, [ids]);
  return new Set(result.rows.map((r) => Number(r.id)));
}

export async function isPayoutBlocked(userId: number): Promise<boolean> {
  return (await blockedPayees([userId])).has(userId);
}

/** Which of these people Stripe can send money to, and pay out to their bank. */
export async function activePayees(userIds: number[]): Promise<Set<number>> {
  const result = await pool.query(
    `SELECT x.id FROM unnest($1::int[]) AS x(id) WHERE ${payoutActiveSql("x.id")}`,
    [[...new Set(userIds)]]
  );
  return new Set(result.rows.map((r) => Number(r.id)));
}

export async function isPayoutActive(userId: number): Promise<boolean> {
  return (await activePayees([userId])).has(userId);
}

// ---------------------------------------------------------------------------
// What the person sees
// ---------------------------------------------------------------------------

export interface PayoutState {
  /** Stripe is set up on this server. */
  available: boolean;
  /** "test": nothing here moves real money. */
  mode: StripeMode | null;
  /** This account earns money through MDTMS. */
  applies: boolean;
  /** Show Payouts in the menu: the rule or card payments are on, or this person has registered before. */
  in_menu: boolean;
  /** The admin's rule is on. */
  required: boolean;
  /** Cannot take MDTMS work until registered. */
  blocked: boolean;
  exempt: boolean;
  /** Register before this day; null when there is no rule, or nothing left to do. */
  deadline: string | null;
  status: PayoutStatus | "none";
  /** The form on Stripe was filled in once. */
  details_submitted: boolean;
  due_count: number;
  /** Stripe stops payouts after this day if it still misses something. */
  due_by: string | null;
  bank: { name: string; last4: string } | null;
  needs_szp: boolean;
  terms_version: string;
  terms_accepted: boolean;
}

interface PayeeRow {
  id: number;
  full_name: string;
  company_name: string;
  email: string;
  szp_subject_id: string | null;
  payout_exempt: boolean;
  roles: PayeeRole[];
  payee_since: Date | null;
  account: AccountRow | null;
}

interface AccountRow {
  stripe_account_id: string | null;
  attempt: number;
  status: PayoutStatus;
  details_submitted: boolean;
  payout_rules_set: boolean;
  due_count: number;
  due_by: Date | null;
  bank_name: string | null;
  bank_last4: string | null;
  terms_version: string | null;
}

async function loadPayee(userId: number): Promise<PayeeRow> {
  const [user, account] = await Promise.all([
    pool.query(
      `SELECT u.id, u.full_name, u.company_name, u.email, u.szp_subject_id, u.payout_exempt,
              ARRAY(SELECT ur.role FROM user_roles ur WHERE ur.user_id = u.id AND ur.role IN (${PAYEE_ROLES_SQL}) ORDER BY ur.role) AS roles,
              (SELECT MIN(ur.created_at) FROM user_roles ur WHERE ur.user_id = u.id AND ur.role IN (${PAYEE_ROLES_SQL})) AS payee_since
       FROM users u WHERE u.id = $1`,
      [userId]
    ),
    pool.query(`SELECT * FROM payout_accounts WHERE user_id = $1 AND livemode = $2`, [userId, isLiveMode()]),
  ]);
  const u = user.rows[0];
  if (!u) throw new PayoutError("Account not found", 404);
  return {
    id: Number(u.id),
    full_name: String(u.full_name ?? ""),
    company_name: String(u.company_name ?? ""),
    email: String(u.email),
    szp_subject_id: u.szp_subject_id ?? null,
    payout_exempt: Boolean(u.payout_exempt),
    roles: u.roles as PayeeRole[],
    payee_since: u.payee_since ? new Date(u.payee_since) : null,
    account: (account.rows[0] as AccountRow | undefined) ?? null,
  };
}

const needsSzp = (p: PayeeRow) => getSzpConfig() != null && !p.szp_subject_id;

export async function getPayoutState(userId: number): Promise<PayoutState> {
  const [settings, payee] = await Promise.all([getPaymentSettings(), loadPayee(userId)]);
  const gateway = getStripeGateway();
  const a = payee.account;
  const applies = payee.roles.length > 0;
  const status = a?.stripe_account_id ? a.status : "none";
  const required = applies && ruleIsOn(settings);
  const open = required && !payee.payout_exempt && status !== "active";
  const deadline = open ? registrationDeadline(settings, payee.payee_since) : null;
  return {
    available: gateway != null,
    mode: gateway?.mode ?? null,
    applies,
    in_menu: gateway != null && applies && (settings.payouts_required || settings.card_payments || status !== "none"),
    required,
    blocked: deadline != null && deadline.getTime() <= Date.now(),
    exempt: payee.payout_exempt,
    deadline: deadline ? deadline.toISOString() : null,
    status,
    details_submitted: Boolean(a?.details_submitted),
    due_count: a?.due_count ?? 0,
    due_by: a?.due_by ? new Date(a.due_by).toISOString() : null,
    bank: a?.bank_last4 ? { name: a.bank_name ?? "Bank account", last4: a.bank_last4 } : null,
    needs_szp: applies && status === "none" && needsSzp(payee),
    terms_version: PAYOUT_TERMS_VERSION,
    terms_accepted: a?.terms_version === PAYOUT_TERMS_VERSION,
  };
}

// ---------------------------------------------------------------------------
// Registering
// ---------------------------------------------------------------------------

/**
 * Opens (or re-opens) the registration on Stripe and returns the address of
 * Stripe's page. The address works once and only for a few minutes, so a new
 * one is made each time and it is never stored or sent by message.
 */
export async function startPayoutRegistration(userId: number, acceptTerms: boolean): Promise<{ url: string }> {
  const gateway = requireStripe();
  const site = publicSiteUrl();
  if (!site) throw new PayoutError("This server does not know its website address (MDTMS_PUBLIC_URL)", 503);
  const payee = await loadPayee(userId);
  if (payee.roles.length === 0) {
    throw new PayoutError("Only sellers, drivers and Pit-Stop providers are paid by MDTMS", 409);
  }
  if (!payee.account?.stripe_account_id && needsSzp(payee)) {
    throw new PayoutError("Connect your Safe Zone Patrol account first, then register for payouts", 409);
  }
  if (payee.account?.terms_version !== PAYOUT_TERMS_VERSION) {
    if (!acceptTerms) throw new PayoutError("Read and accept the payout terms first", 422);
    await pool.query(
      `INSERT INTO payout_accounts (user_id, livemode, terms_version, terms_accepted_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (user_id, livemode)
       DO UPDATE SET terms_version = EXCLUDED.terms_version, terms_accepted_at = NOW(), updated_at = NOW()`,
      [userId, isLiveMode(), PAYOUT_TERMS_VERSION]
    );
  }

  let accountId = payee.account?.status === "closed" ? null : payee.account?.stripe_account_id ?? null;
  if (!accountId) {
    const attempt = (payee.account?.attempt ?? 1) + (payee.account?.status === "closed" ? 1 : 0);
    const name = payee.company_name || payee.full_name || payee.email;
    // The same key gives the same Stripe account, so pressing twice cannot open two.
    const details = crypto.createHash("sha256").update(`${payee.email}|${name}`).digest("hex").slice(0, 16);
    const created = await gateway.createAccount({
      user_id: userId,
      email: payee.email,
      name,
      key: `mdtms-account-${userId}-${attempt}-${details}`,
    });
    accountId = created.id;
    await pool.query(
      `UPDATE payout_accounts
       SET stripe_account_id = $3, attempt = $4, status = 'incomplete', details_submitted = FALSE, transfers_active = FALSE,
           payouts_enabled = FALSE, payout_rules_set = FALSE, due_count = 0, checking_count = 0, due_by = NULL,
           disabled_reason = NULL, bank_name = NULL, bank_last4 = NULL, updated_at = NOW()
       WHERE user_id = $1 AND livemode = $2 AND stripe_account_id IS DISTINCT FROM $3`,
      [userId, isLiveMode(), accountId, attempt]
    );
  }
  const url = await gateway.createOnboardingLink(accountId, {
    return_url: `${site}/payouts?registration=return`,
    refresh_url: `${site}/payouts?registration=again`,
  });
  return { url };
}

/** Stripe's own page where the person sees their payouts and changes their bank account. */
export async function openPayoutDashboard(userId: number): Promise<{ url: string }> {
  const gateway = requireStripe();
  const { account } = await loadPayee(userId);
  if (!account?.stripe_account_id || !account.details_submitted) {
    throw new PayoutError("Finish your registration first", 409);
  }
  return { url: await gateway.createDashboardLink(account.stripe_account_id) };
}

// ---------------------------------------------------------------------------
// Keeping up with Stripe
// ---------------------------------------------------------------------------

/** Asks Stripe for this person's state again: after they come back, and when they press "Check again". */
export async function refreshPayoutAccount(userId: number): Promise<PayoutState> {
  const { account } = await loadPayee(userId);
  if (account?.stripe_account_id && account.status !== "closed") await syncPayoutAccount(account.stripe_account_id);
  return getPayoutState(userId);
}

/** Reads one account from Stripe and saves its state. Accounts MDTMS does not know are left alone. */
export async function syncPayoutAccount(stripeAccountId: string): Promise<PayoutStatus | null> {
  const known = await pool.query(
    `SELECT user_id, payout_rules_set FROM payout_accounts WHERE stripe_account_id = $1 AND livemode = $2`,
    [stripeAccountId, isLiveMode()]
  );
  if (!known.rows[0]) return null;
  const gateway = requireStripe();
  let rulesSet = Boolean(known.rows[0].payout_rules_set);
  if (!rulesSet) {
    // Until this is set Stripe would pay people out on its own timetable, past the MDTMS records.
    try {
      await gateway.setPayoutRules(stripeAccountId);
      await pool.query(`UPDATE payout_accounts SET payout_rules_set = TRUE WHERE stripe_account_id = $1`, [stripeAccountId]);
      rulesSet = true;
    } catch (err) {
      console.error(`[payouts] payout rules of ${stripeAccountId} not set yet:`, err instanceof Error ? err.message : err);
    }
  }
  const a = await gateway.getAccount(stripeAccountId);
  const found = payoutStatus(a);
  const status = found === "active" && !rulesSet ? "in_review" : found;
  const saved = await pool.query(
    `UPDATE payout_accounts p
     SET status = $2, details_submitted = $3, transfers_active = $4, payouts_enabled = $5, due_count = $6, checking_count = $7,
         due_by = $8, disabled_reason = $9, bank_name = $10, bank_last4 = $11, checked_at = NOW(), updated_at = NOW()
     FROM (SELECT user_id, livemode, status, due_by FROM payout_accounts WHERE stripe_account_id = $1 FOR UPDATE) old
     WHERE p.user_id = old.user_id AND p.livemode = old.livemode
     RETURNING p.user_id, old.status AS old_status, old.due_by AS old_due_by`,
    [
      stripeAccountId, status, a.details_submitted, a.transfers_active, a.payouts_enabled, a.due_count, a.checking_count,
      a.due_by, a.disabled_reason, a.bank?.name ?? null, a.bank?.last4 ?? null,
    ]
  );
  const row = saved.rows[0];
  if (!row) return null;
  const userId = Number(row.user_id);
  const was = String(row.old_status) as PayoutStatus;
  if (status === "active" && was !== "active") {
    await tellPayee(userId, "You are registered for payouts", "Stripe has accepted your registration. You can take MDTMS work and be paid to your bank account.");
  } else if (was === "active" && status !== "active") {
    await tellPayee(
      userId,
      "Your payout registration needs attention",
      status === "restricted"
        ? "Stripe has stopped payouts on your account. Open your payouts page to see what to do."
        : "Stripe needs more information before it can pay you. Open your payouts page to add it."
    );
  } else if (status === "active" && a.due_by && !row.old_due_by) {
    await tellPayee(
      userId,
      "Stripe needs more information",
      `Add it before ${dayText(a.due_by)} to keep receiving your money. Open your payouts page to see what is missing.`
    );
  }
  return status;
}

/** Asks Stripe again about accounts not checked for a day, in case one of its messages never arrived. */
export async function recheckPayoutAccounts(limit = 5): Promise<number> {
  if (!getStripeGateway()) return 0;
  const result = await pool.query(
    `SELECT stripe_account_id FROM payout_accounts
     WHERE livemode = $1 AND stripe_account_id IS NOT NULL AND (details_submitted OR status = 'active') AND status <> 'closed'
       AND (checked_at IS NULL OR checked_at < NOW() - INTERVAL '1 day')
     ORDER BY checked_at NULLS FIRST LIMIT $2`,
    [isLiveMode(), limit]
  );
  for (const row of result.rows) {
    await syncPayoutAccount(String(row.stripe_account_id)).catch((err) =>
      console.error(`[payouts] check of ${row.stripe_account_id} failed:`, err instanceof Error ? err.message : err)
    );
    // Also after a failure, so one broken account cannot hold up the others.
    await pool.query(`UPDATE payout_accounts SET checked_at = NOW() WHERE stripe_account_id = $1`, [row.stripe_account_id]);
  }
  return result.rows.length;
}

/** The person (or Stripe) ended the connection between their Stripe account and MDTMS. */
export async function closePayoutAccount(stripeAccountId: string): Promise<void> {
  const result = await pool.query(
    `UPDATE payout_accounts SET status = 'closed', transfers_active = FALSE, payouts_enabled = FALSE, updated_at = NOW()
     WHERE stripe_account_id = $1 AND livemode = $2 AND status <> 'closed' RETURNING user_id`,
    [stripeAccountId, isLiveMode()]
  );
  if (result.rows[0]) {
    await tellPayee(
      Number(result.rows[0].user_id),
      "Your payout account is disconnected",
      "MDTMS can no longer pay you. Register again on your payouts page."
    );
  }
}

// ---------------------------------------------------------------------------
// Notices about the rule
// ---------------------------------------------------------------------------

export function dayText(date: Date): string {
  return date.toLocaleDateString("en-CA", { month: "long", day: "numeric", year: "numeric", timeZone: PAYOUT_TIME_ZONE });
}

/** Tells one person on the website and, when they are linked, in their Safe Zone Patrol app. */
export async function tellPayee(userId: number, title: string, body: string): Promise<void> {
  await notifyUsers({ user_ids: [userId], type: "payment", title, body, link: "/payouts" });
  void sendSzpNotice({ user_id: userId, title, body, path: "/payouts", link_label: "Open payouts" });
}

/** "Your driver work stops": what being unregistered means for the roles somebody holds. */
export function withoutRegistration(roles: PayeeRole[]): string {
  const parts: string[] = [];
  if (roles.includes("driver")) parts.push("you are not offered deliveries");
  if (roles.includes("pitstop")) parts.push("your Pit-Stop storage is not offered");
  if (roles.includes("sender")) parts.push("buyers can only pick up your items and pay cash");
  if (parts.length < 2) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

type NoticeKind = "start" | "reminder" | "off";

/** Tells people about the rule: when it starts, 3 days before their time is up, and when it is up. Once each. */
export async function sendPayoutRuleNotices(now = new Date(), limit = 50): Promise<number> {
  const s = await getPaymentSettings();
  if (!ruleIsOn(s)) return 0;
  const since = new Date(s.payouts_required_since!);
  const end = graceEnd(s);
  const inReminder = now.getTime() >= end.getTime() - REMINDER_DAYS * DAY_MS && now < end;
  const due = await pool.query(
    `SELECT x.*, CASE
         WHEN x.payee_since > $1 THEN 'start'
         WHEN $2::boolean THEN 'off'
         WHEN $3::boolean THEN 'reminder'
         ELSE 'start' END AS kind
     FROM (
       SELECT u.id,
              ARRAY(SELECT ur.role FROM user_roles ur WHERE ur.user_id = u.id AND ur.role IN (${PAYEE_ROLES_SQL}) ORDER BY ur.role) AS roles,
              (SELECT MIN(ur.created_at) FROM user_roles ur WHERE ur.user_id = u.id AND ur.role IN (${PAYEE_ROLES_SQL})) AS payee_since
       FROM users u
       WHERE u.is_active AND NOT u.payout_exempt
         AND NOT EXISTS (SELECT 1 FROM payout_accounts pa WHERE pa.user_id = u.id AND pa.livemode = $4 AND pa.status = 'active')
     ) x
     WHERE x.payee_since IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM payout_notices n WHERE n.user_id = x.id AND n.rule_since = $1 AND n.kind = CASE
           WHEN x.payee_since > $1 THEN 'start' WHEN $2::boolean THEN 'off' WHEN $3::boolean THEN 'reminder' ELSE 'start' END)
     ORDER BY x.id LIMIT $5`,
    [since, now >= end, inReminder, isLiveMode(), limit]
  );
  let sent = 0;
  for (const row of due.rows) {
    const kind = String(row.kind) as NoticeKind;
    const claimed = await pool.query(
      `INSERT INTO payout_notices (user_id, kind, rule_since) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING user_id`,
      [row.id, kind, since]
    );
    if (!claimed.rows[0]) continue;
    const without = withoutRegistration(row.roles as PayeeRole[]);
    const isNew = new Date(row.payee_since) > since;
    if (kind === "off") {
      await tellPayee(Number(row.id), "Register for payouts to keep working", `The time to register has passed. Until you finish, ${without}. Jobs you already accepted can be completed.`);
    } else if (isNew) {
      await tellPayee(Number(row.id), "Register for payouts to start", `MDTMS pays you to your bank account through Stripe. Until you finish registering, ${without}.`);
    } else {
      await tellPayee(
        Number(row.id),
        kind === "reminder" ? `Register for payouts before ${dayText(end)}` : "Register for payouts",
        `MDTMS now pays you to your bank account through Stripe. Register before ${dayText(end)}. After that, ${without} until you finish.`
      );
    }
    sent += 1;
  }
  return sent;
}

// ---------------------------------------------------------------------------
// For the admin
// ---------------------------------------------------------------------------

export interface PayeeSummary {
  user_id: number;
  full_name: string;
  email: string;
  roles: PayeeRole[];
  status: PayoutStatus | "none";
  blocked: boolean;
  exempt: boolean;
  exempt_note: string | null;
  checked_at: string | null;
}

export async function listPayees(filter: {
  q?: string;
  show?: "all" | "active" | "waiting" | "blocked" | "exempt";
  page?: number;
  pageSize?: number;
}): Promise<{ items: PayeeSummary[]; total: number; page: number; page_size: number; counts: Record<"all" | "active" | "waiting" | "blocked" | "exempt", number> }> {
  const pageSize = Math.min(Math.max(Math.trunc(filter.pageSize ?? 25), 1), 100);
  const page = Math.max(Math.trunc(filter.page ?? 1), 1);
  const blocked = await payoutBlockedSql("u.id");
  const params: unknown[] = [isLiveMode()];
  let search = "";
  const q = filter.q?.trim().toLowerCase();
  if (q) {
    params.push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    search = `AND (LOWER(u.full_name) LIKE $2 OR LOWER(u.email) LIKE $2 OR LOWER(u.company_name) LIKE $2)`;
  }
  const base = `
    SELECT u.id, u.full_name, u.company_name, u.email, u.payout_exempt, u.payout_exempt_note, pa.checked_at,
           ARRAY(SELECT ur.role FROM user_roles ur WHERE ur.user_id = u.id AND ur.role IN (${PAYEE_ROLES_SQL}) ORDER BY ur.role) AS roles,
           CASE WHEN pa.stripe_account_id IS NULL THEN 'none' ELSE pa.status END AS status,
           ${blocked} AS blocked
    FROM users u LEFT JOIN payout_accounts pa ON pa.user_id = u.id AND pa.livemode = $1
    WHERE u.is_active AND EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role IN (${PAYEE_ROLES_SQL})) ${search}`;
  const tests = {
    all: "TRUE",
    active: "x.status = 'active'",
    waiting: "x.status <> 'active' AND NOT x.payout_exempt",
    blocked: "x.blocked",
    exempt: "x.payout_exempt",
  } as const;
  const keys = Object.keys(tests) as (keyof typeof tests)[];
  const count = await pool.query(
    `SELECT ${keys.map((k) => `COUNT(*) FILTER (WHERE ${tests[k]})::int AS "${k}"`).join(", ")} FROM (${base}) x`,
    params
  );
  const counts = Object.fromEntries(keys.map((k) => [k, Number(count.rows[0]?.[k] ?? 0)])) as Record<keyof typeof tests, number>;
  const show = filter.show ?? "all";
  const rows = await pool.query(
    `SELECT * FROM (${base}) x WHERE ${tests[show]}
     ORDER BY x.blocked DESC, LOWER(x.full_name), x.id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
    params
  );
  return {
    items: rows.rows.map((r) => ({
      user_id: Number(r.id),
      full_name: String(r.company_name || r.full_name || ""),
      email: String(r.email),
      roles: r.roles as PayeeRole[],
      status: String(r.status) as PayoutStatus | "none",
      blocked: Boolean(r.blocked),
      exempt: Boolean(r.payout_exempt),
      exempt_note: r.payout_exempt_note ?? null,
      checked_at: r.checked_at ? new Date(r.checked_at).toISOString() : null,
    })),
    total: counts[show],
    page,
    page_size: pageSize,
    counts,
  };
}

/** Lets one person work without registering, or ends that. They still cannot be paid by card until they register. */
export async function setPayoutExempt(userId: number, adminId: number, exempt: boolean, note: string): Promise<PayoutState> {
  const why = note.trim().slice(0, 500);
  if (exempt && why.length < 3) throw new PayoutError("Say why this person does not have to register", 400);
  const result = await pool.query(
    `UPDATE users SET payout_exempt = $2, payout_exempt_note = $3, updated_at = NOW()
     WHERE id = $1 AND payout_exempt <> $2 RETURNING full_name`,
    [userId, exempt, exempt ? why : null]
  );
  const row = result.rows[0];
  if (!row) {
    const found = await pool.query(`SELECT 1 FROM users WHERE id = $1`, [userId]);
    throw found.rows[0] ? new PayoutError("Nothing changed", 409) : new PayoutError("Account not found", 404);
  }
  await logAdminAction({
    adminId,
    targetType: "user",
    targetId: userId,
    action: exempt ? "payout.exempt" : "payout.require",
    summary: exempt ? `${row.full_name} may work without registering for payouts: ${why}` : `${row.full_name} must register for payouts again`,
    details: { note: why || null },
  });
  return getPayoutState(userId);
}
