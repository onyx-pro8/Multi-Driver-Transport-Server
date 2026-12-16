/**
 * Shared vocabulary for the MDTMS Draft workflow.
 */

/** Delivery and availability time slots. "anytime" covers the whole day. */
export const TIME_SLOTS = ["morning", "noon", "evening", "anytime"] as const;
export type TimeSlot = (typeof TIME_SLOTS)[number];

/** Clock slots that have fixed hours (admin-configurable). */
export const CLOCK_SLOTS = ["morning", "noon", "evening"] as const;
export type ClockSlot = (typeof CLOCK_SLOTS)[number];

/**
 * Temperature classes. Storage boxes say normal / chilled / frozen; the seller
 * form shows "cooler" for chilled, so products use the same three values.
 */
export const TEMPERATURES = ["normal", "chilled", "frozen"] as const;
export type Temperature = (typeof TEMPERATURES)[number];

export interface SlotHours {
  start: string; // "HH:MM"
  end: string; // "HH:MM"
}

export interface MdtmsSettings {
  /** Hours for morning / noon / evening. */
  slot_hours: Record<ClockSlot, SlotHours>;
  /** System storage rate per hour for each temperature class. */
  storage_base_rates: Record<Temperature, number>;
  /** How long a driver has to answer a request before it expires. */
  response_timeout_minutes: number;
  /** How early a TRANSFER-NOTIFICATION goes out before a handover. */
  transfer_notice_minutes: number;
}

export const MDTMS_SETTINGS_DEFAULTS: MdtmsSettings = {
  slot_hours: {
    morning: { start: "06:00", end: "12:00" },
    noon: { start: "12:00", end: "17:00" },
    evening: { start: "17:00", end: "22:00" },
  },
  storage_base_rates: { normal: 1, chilled: 1.5, frozen: 2 },
  response_timeout_minutes: 30,
  transfer_notice_minutes: 60,
};

/** One hour in a storage box: the provider's own rate, or the system's when the admin chose that or none is set. */
export function storageRatePerHour(
  box: { temperature: unknown; user_rate_per_hour: unknown; system_rate_per_hour: unknown; use_system_rate: unknown },
  base: Record<Temperature, number>
): number {
  const rate = (value: unknown) => (value == null ? null : Number(value));
  const system = rate(box.system_rate_per_hour) ?? base[String(box.temperature) as Temperature] ?? 0;
  return box.use_system_rate ? system : (rate(box.user_rate_per_hour) ?? system);
}

/** True when `slot` covers the given minute of the day (0–1439). */
export function slotCoversMinute(
  slot: TimeSlot,
  minuteOfDay: number,
  hours: Record<ClockSlot, SlotHours>
): boolean {
  if (slot === "anytime") return true;
  const range = hours[slot];
  if (!range) return false;
  const start = clockToMinutes(range.start);
  const end = clockToMinutes(range.end);
  if (start == null || end == null) return false;
  return end > start
    ? minuteOfDay >= start && minuteOfDay < end
    : minuteOfDay >= start || minuteOfDay < end;
}

export function clockToMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 24 || m > 59 || (h === 24 && m > 0)) return null;
  return h * 60 + m;
}

/** Two slot lists can meet if either has "anytime" or they share a slot. */
export function slotsOverlap(a: readonly TimeSlot[], b: readonly TimeSlot[]): boolean {
  if (a.length === 0 || b.length === 0) return true;
  if (a.includes("anytime") || b.includes("anytime")) return true;
  return a.some((slot) => b.includes(slot));
}

/** A seller's time slots as stored: "anytime" alone covers the whole day, otherwise the clock slots in day order. */
export function normalizeOfferSlots(slots: readonly unknown[]): TimeSlot[] {
  if (slots.length === 0 || slots.includes("anytime")) return ["anytime"];
  const clock = CLOCK_SLOTS.filter((slot) => slots.includes(slot));
  return clock.length > 0 ? clock : ["anytime"];
}

/** The slots a buyer may choose from for an item: the seller's, or all four when the seller offers the whole day. */
export function buyerSlots(offered: readonly unknown[]): TimeSlot[] {
  const slots = normalizeOfferSlots(offered);
  return slots.includes("anytime") || slots.length === CLOCK_SLOTS.length ? [...TIME_SLOTS] : slots;
}

// ---------------------------------------------------------------------------
// Seller listings (Draft: Seller "Post Item")
// ---------------------------------------------------------------------------

export const PRODUCT_CATEGORIES = ["vegetables", "fruits", "meat", "meals", "miscellaneous"] as const;
export type ProductCategory = (typeof PRODUCT_CATEGORIES)[number];

export const PRODUCT_UNITS = ["kg", "lb", "each", "box", "meal"] as const;
export type ProductUnit = (typeof PRODUCT_UNITS)[number];

/** lb and kg are weights, so one of them always weighs the same and the seller is not asked. */
const POUNDS_PER_WEIGHT_UNIT: Partial<Record<ProductUnit, number>> = { lb: 1, kg: 2.20462 };

/** Pounds in one of the listing's unit: fixed for lb and kg, the seller's own figure for the rest. */
export function poundsPerUnit(unit: ProductUnit, unitWeightLbs: number | null | undefined): number | null {
  return POUNDS_PER_WEIGHT_UNIT[unit] ?? (unitWeightLbs != null && unitWeightLbs > 0 ? unitWeightLbs : null);
}

export const PRODUCT_STATUSES = ["draft", "published", "paused", "sold_out"] as const;
export type ProductStatus = (typeof PRODUCT_STATUSES)[number];

/** mdtms = drivers deliver it; pickup = the buyer collects it from the seller. */
export const DELIVERY_OPTIONS = ["mdtms", "pickup"] as const;
export type DeliveryOption = (typeof DELIVERY_OPTIONS)[number];

/** PFF = payment forwarded first, COD = cash on delivery, online is record-only. */
export const PAYMENT_TYPES = ["pff", "cod", "cash", "online"] as const;
export type PaymentType = (typeof PAYMENT_TYPES)[number];

/** Payment types that need a driver to carry the money. */
export const DRIVER_PAYMENT_TYPES: readonly PaymentType[] = ["pff", "cod"];

/** SZP SERVICE "Products" subtopic for each listing category. */
export const SZP_PRODUCT_SUBTOPIC: Record<ProductCategory, string> = {
  vegetables: "vegetable",
  fruits: "fruits",
  meat: "poultry_meat",
  meals: "others",
  miscellaneous: "others",
};
