/**
 * Card payments, payouts and the rules around them.
 *
 * MDTMS pays people in Canada only for now: Stripe has to support both the
 * platform's country and the person's. Everything is charged, kept and paid
 * out in Canadian dollars, as whole cents.
 */

export const PAYOUT_COUNTRY = "CA";
export const PAYOUT_COUNTRY_NAME = "Canada";
export const PAYMENT_CURRENCY = "CAD";
/** Days and times of the payout run follow the platform's own clock. */
export const PAYOUT_TIME_ZONE = "America/Toronto";

/** Raise this when the payout terms change: everybody is asked to accept them again. */
export const PAYOUT_TERMS_VERSION = "2026-12";

/** The people who earn money through MDTMS, by role. */
export const PAYEE_ROLES = ["sender", "driver", "pitstop"] as const;
export type PayeeRole = (typeof PAYEE_ROLES)[number];

export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export interface PaymentSettings {
  /** Sellers, drivers and Pit-Stop providers must register for payouts before they can work. */
  payouts_required: boolean;
  /** When the rule was switched on. The time to register counts from here. */
  payouts_required_since: string | null;
  /** Days people who already had an account get to register. */
  grace_days: number;
  /** Buyers can pay by card inside MDTMS. */
  card_payments: boolean;
  /** The platform's fee on a card order: a fixed amount plus a share of the order. Null = not decided yet. */
  platform_fee_fixed: number | null;
  platform_fee_percent: number | null;
  /** Hours between a delivery and the seller's money being released. */
  seller_hold_hours: number;
  /** Hours between a finished job and a driver's or Pit-Stop's money being released. */
  service_hold_hours: number;
  /** The most storage a buyer pays for at each hand-over, in hours. */
  storage_limit_hours: number;
  /** Send everybody's available money to their bank once a week. */
  weekly_payouts: boolean;
  payout_weekday: Weekday;
  /** Smallest payout, in dollars. */
  minimum_payout: number;
  /** What new listings and driver zones are priced in. */
  default_currency: "USD" | "CAD";
}

export const PAYMENT_SETTINGS_DEFAULTS: PaymentSettings = {
  payouts_required: false,
  payouts_required_since: null,
  grace_days: 14,
  card_payments: false,
  platform_fee_fixed: null,
  platform_fee_percent: null,
  seller_hold_hours: 72,
  service_hold_hours: 24,
  storage_limit_hours: 12,
  weekly_payouts: true,
  payout_weekday: "friday",
  minimum_payout: 10,
  default_currency: "USD",
};

/** Dollars (as stored on orders and segments) to whole cents, without float drift. */
export function toCents(amount: number | string | null | undefined): number {
  const n = Number(amount ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON * Math.sign(n)) * 100);
}

export function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

/** "CA$12.50", the way amounts are written in notices. */
export function cadText(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.round(cents));
  const whole = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}CA$${whole}.${String(abs % 100).padStart(2, "0")}`;
}
