import { pool } from "../database";
import {
  PAYMENT_SETTINGS_DEFAULTS,
  PAYOUT_COUNTRY,
  PAYOUT_COUNTRY_NAME,
  WEEKDAYS,
  toCents,
  type PaymentSettings,
  type Weekday,
} from "../models/payments.model";
import { getStripeGateway, readStripeConfig, recentRefusal, StripeCallError, type StripeMode } from "./stripeGateway.service";

/** The admin's payment and payout rules. Everything is off until an admin turns it on. */

const KEY = "payment_settings";
const CACHE_TTL_MS = 30_000;
let cache: { value: PaymentSettings; loadedAt: number } | null = null;

export class PaymentSettingsError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function numberIn(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  return value != null && value !== "" && Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

function feeOrNull(value: unknown, max: number): number | null {
  const n = Number(value);
  return value != null && value !== "" && Number.isFinite(n) && n >= 0 && n <= max ? n : null;
}

function merge(raw: unknown): PaymentSettings {
  const d = PAYMENT_SETTINGS_DEFAULTS;
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<PaymentSettings>;
  const since = r.payouts_required_since ? new Date(r.payouts_required_since) : null;
  const sinceOk = since != null && !Number.isNaN(since.getTime());
  return {
    payouts_required: r.payouts_required === true && sinceOk,
    payouts_required_since: r.payouts_required === true && sinceOk ? since.toISOString() : null,
    grace_days: Math.round(numberIn(r.grace_days, d.grace_days, 0, 90)),
    card_payments: r.card_payments === true,
    platform_fee_fixed: feeOrNull(r.platform_fee_fixed, 1000),
    platform_fee_percent: feeOrNull(r.platform_fee_percent, 50),
    seller_hold_hours: Math.round(numberIn(r.seller_hold_hours, d.seller_hold_hours, 0, 720)),
    service_hold_hours: Math.round(numberIn(r.service_hold_hours, d.service_hold_hours, 0, 720)),
    storage_limit_hours: Math.round(numberIn(r.storage_limit_hours, d.storage_limit_hours, 1, 168)),
    weekly_payouts: r.weekly_payouts !== false,
    payout_weekday: WEEKDAYS.includes(r.payout_weekday as Weekday) ? (r.payout_weekday as Weekday) : d.payout_weekday,
    minimum_payout: numberIn(r.minimum_payout, d.minimum_payout, 1, 1000),
    default_currency: r.default_currency === "CAD" ? "CAD" : "USD",
  };
}

export function clearPaymentSettingsCache(): void {
  cache = null;
}

/**
 * The current rules. When the database cannot be read the last known rules
 * stay in force: falling back to "everything off" would let blocked people work.
 */
export async function getPaymentSettings(options: { fresh?: boolean } = {}): Promise<PaymentSettings> {
  if (!options.fresh && cache && Date.now() - cache.loadedAt < CACHE_TTL_MS) return cache.value;
  try {
    const result = await pool.query(`SELECT value FROM system_settings WHERE key = $1`, [KEY]);
    const value = merge(result.rows[0]?.value ? JSON.parse(String(result.rows[0].value)) : null);
    cache = { value, loadedAt: Date.now() };
    return value;
  } catch (err) {
    if (cache) return cache.value;
    throw err;
  }
}

/** Buyers can pay by card on this server now. */
export async function cardPaymentsOn(): Promise<boolean> {
  return (await getPaymentSettings()).card_payments && getStripeGateway() != null;
}

/** The platform has decided what it charges on a card order. */
export function platformFeeIsSet(s: PaymentSettings): boolean {
  return (s.platform_fee_fixed ?? 0) > 0 || (s.platform_fee_percent ?? 0) > 0;
}

/** The platform's fee on an order of this size, in cents. */
export function platformFeeCents(s: PaymentSettings, orderCents: number): number {
  return toCents(s.platform_fee_fixed ?? 0) + Math.round((orderCents * (s.platform_fee_percent ?? 0)) / 100);
}

export type PaymentSettingsPatch = Partial<Omit<PaymentSettings, "payouts_required_since">>;

export async function updatePaymentSettings(patch: PaymentSettingsPatch): Promise<PaymentSettings> {
  const current = await getPaymentSettings({ fresh: true });
  const next: PaymentSettings = { ...current, ...patch };
  const turningOn = (next.payouts_required && !current.payouts_required) || (next.card_payments && !current.card_payments);
  if (turningOn && !getStripeGateway()) {
    throw new PaymentSettingsError(readStripeConfig().problem ?? "Stripe is not set up on this server", 409);
  }
  if (next.card_payments && !platformFeeIsSet(next)) {
    throw new PaymentSettingsError("Set the platform fee before buyers can pay by card", 409);
  }
  if (next.payouts_required !== current.payouts_required) {
    next.payouts_required_since = next.payouts_required ? new Date().toISOString() : null;
  }
  const value = merge(next);
  await pool.query(
    `INSERT INTO system_settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [KEY, JSON.stringify(value)]
  );
  cache = { value, loadedAt: Date.now() };
  return value;
}

/** The website's own address, for the links Stripe sends people back to. */
export function publicSiteUrl(): string | null {
  const raw = process.env.MDTMS_PUBLIC_URL || process.env.CORS_ORIGIN?.split(",")[0] || "";
  return raw.trim().replace(/\/+$/, "") || null;
}

export interface StripeConnectionCheck {
  ready: boolean;
  mode: StripeMode | null;
  /** What has to be fixed before payments can work. */
  problems: string[];
  /** Works, but should be changed. */
  warnings: string[];
  last_event_at: string | null;
}

/** Asks Stripe about this server's account, so the admin sees what is still missing. */
export async function checkStripeConnection(): Promise<StripeConnectionCheck> {
  const gateway = getStripeGateway();
  const { config, problem } = readStripeConfig();
  const check: StripeConnectionCheck = { ready: false, mode: gateway?.mode ?? null, problems: [], warnings: [], last_event_at: null };
  if (!gateway) {
    check.problems.push(problem ?? "Stripe is not set up on this server");
    return check;
  }
  const site = publicSiteUrl();
  if (!site) check.problems.push("MDTMS_PUBLIC_URL is not set in the server's .env");
  else if (gateway.mode === "live" && !site.startsWith("https://")) {
    check.problems.push("MDTMS_PUBLIC_URL must start with https:// for real payments");
  }
  const secrets = config?.webhookSecrets.length ?? 2;
  if (secrets === 0) {
    // Without Stripe's messages MDTMS asks Stripe itself every minute. That is enough to try it out, not for real money.
    if (gateway.mode === "live") check.problems.push("The webhook secrets are not set, so MDTMS will not hear when somebody pays or registers");
    else check.warnings.push("The webhook secrets are not set. MDTMS asks Stripe itself every minute, which is enough for a test, but it does not hear about new disputes");
  } else if (secrets === 1) check.warnings.push("Only one of the two webhook secrets is set (STRIPE_WEBHOOK_SECRET, STRIPE_CONNECT_WEBHOOK_SECRET)");
  try {
    const platform = await gateway.getPlatform();
    if (platform.country !== PAYOUT_COUNTRY) {
      check.problems.push(`The Stripe account is not in ${PAYOUT_COUNTRY_NAME} (it is in ${platform.country ?? "an unknown country"})`);
    }
    if (!platform.charges_enabled) {
      const text = "Stripe has not activated this account yet, so it cannot take payments";
      if (gateway.mode === "live") check.problems.push(text);
      else check.warnings.push(text);
    }
    if (platform.payout_interval !== "manual") {
      check.warnings.push(
        "Set the Stripe account's own payouts to manual: money held for sellers and drivers must not go to the platform's bank"
      );
    }
  } catch (err) {
    check.problems.push(`Stripe refused the connection: ${err instanceof StripeCallError ? err.message : "no answer"}`);
  }
  const last = await pool.query(`SELECT MAX(received_at) AS at FROM stripe_events WHERE livemode = $1`, [gateway.mode === "live"]);
  check.last_event_at = last.rows[0]?.at ? new Date(last.rows[0].at).toISOString() : null;
  if (!check.last_event_at && secrets > 0) check.warnings.push("No message from Stripe has arrived yet");
  const refusal = recentRefusal();
  if (refusal) check.warnings.push(`In the last hour somebody could not go on because Stripe refused it. Stripe's reason: ${refusal.replace(/\.$/, "")}`);
  check.ready = check.problems.length === 0;
  return check;
}
