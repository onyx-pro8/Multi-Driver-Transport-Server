import { pool } from "../database";
import {
  TIME_SLOTS,
  slotCoversMinute,
  type MdtmsSettings,
  type Temperature,
  type TimeSlot,
} from "../models/mdtms.model";
import { getMdtmsSettings } from "./mdtmsSettings.service";
import { listAdminUserIds, notifyUsers } from "./notification.service";
import { userHasRole } from "./participants.service";
import { payoutBlockedSql } from "./payoutAccount.service";

/**
 * Pit-Stop storage boxes: where one driver leaves a package for the next.
 *
 * Status flow: draft → pending (submitted, every field set) → approved,
 * rejected or suspended by an admin. Editing size, place, temperature or
 * rate on an approved box sends it back to pending.
 */

export const STORAGE_STATUSES = ["draft", "pending", "approved", "rejected", "suspended"] as const;
export type StorageStatus = (typeof STORAGE_STATUSES)[number];

export class PitStopError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export interface StorageInput {
  name?: string;
  company_name?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
  length_in?: number | null;
  width_in?: number | null;
  depth_in?: number | null;
  max_weight_lbs?: number | null;
  quantity?: number;
  temperature?: Temperature;
  available_from?: string | null;
  available_until?: string | null;
  time_slots?: TimeSlot[];
  user_rate_per_hour?: number | null;
}

export interface PitStopStorage {
  id: number;
  owner_user_id: number;
  owner_name: string;
  owner_email: string | null;
  name: string;
  company_name: string;
  address: string;
  lat: number | null;
  lng: number | null;
  length_in: number | null;
  width_in: number | null;
  depth_in: number | null;
  max_weight_lbs: number | null;
  quantity: number;
  temperature: Temperature;
  available_from: string | null;
  available_until: string | null;
  time_slots: TimeSlot[];
  user_rate_per_hour: number | null;
  /** Admin's own rate for this box; null means the base rate for its temperature. */
  system_rate_override: number | null;
  /** The system rate that applies: the override or the temperature base rate. */
  system_rate_per_hour: number;
  use_system_rate: boolean;
  /** What a stay costs per hour: the system rate when switched on, else the user's rate. */
  effective_rate_per_hour: number | null;
  rate_source: "system" | "user";
  status: StorageStatus;
  review_note: string | null;
  reviewed_at: string | null;
  submitted_at: string | null;
  created_at: string;
  updated_at: string;
  /** Fields still needed before the box can be submitted. */
  missing_fields: string[];
  open_now: boolean;
  distance_km?: number;
}

const SELECT_STORAGE = `
  SELECT s.*, u.full_name AS owner_name, u.email AS owner_email
  FROM pitstop_storages s
  JOIN users u ON u.id = s.owner_user_id
`;

/** Changing any of these on an approved box needs a new review. */
const REVIEWED_FIELDS: (keyof StorageInput)[] = [
  "address",
  "lat",
  "lng",
  "length_in",
  "width_in",
  "depth_in",
  "max_weight_lbs",
  "temperature",
  "user_rate_per_hour",
];

function num(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function dateOnly(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, "0");
    const d = String(value.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(value).slice(0, 10);
}

function iso(value: unknown): string | null {
  return value ? new Date(String(value)).toISOString() : null;
}

export function missingStorageFields(row: {
  name: string;
  company_name: string;
  address: string;
  lat: number | null;
  lng: number | null;
  length_in: number | null;
  width_in: number | null;
  depth_in: number | null;
  max_weight_lbs: number | null;
  quantity: number;
  available_from: string | null;
  time_slots: TimeSlot[];
  user_rate_per_hour: number | null;
}): string[] {
  const missing: string[] = [];
  if (!row.name.trim()) missing.push("name");
  if (!row.company_name.trim()) missing.push("company_name");
  if (!row.address.trim() || row.lat == null || row.lng == null) missing.push("location");
  if (!(row.length_in && row.width_in && row.depth_in)) missing.push("dimensions");
  if (!row.max_weight_lbs) missing.push("max_weight_lbs");
  if (!(row.quantity >= 1)) missing.push("quantity");
  if (!row.available_from) missing.push("available_from");
  if (row.time_slots.length === 0) missing.push("time_slots");
  if (row.user_rate_per_hour == null) missing.push("user_rate_per_hour");
  return missing;
}

/** Is the box taking packages at this moment (date range and time slot)? */
export function isStorageOpenAt(
  storage: Pick<PitStopStorage, "available_from" | "available_until" | "time_slots">,
  at: Date,
  hours: MdtmsSettings["slot_hours"]
): boolean {
  const day = dateOnly(at)!;
  if (storage.available_from && day < storage.available_from) return false;
  if (storage.available_until && day > storage.available_until) return false;
  const minute = at.getHours() * 60 + at.getMinutes();
  return storage.time_slots.some((slot) => slotCoversMinute(slot, minute, hours));
}

function toStorage(row: Record<string, unknown>, settings: MdtmsSettings, now = new Date()): PitStopStorage {
  const temperature = String(row.temperature) as Temperature;
  const override = num(row.system_rate_per_hour);
  const systemRate = override ?? settings.storage_base_rates[temperature] ?? 0;
  const userRate = num(row.user_rate_per_hour);
  const useSystem = Boolean(row.use_system_rate);
  const slots = (Array.isArray(row.time_slots) ? row.time_slots : []).map(String) as TimeSlot[];
  const base = {
    name: String(row.name ?? ""),
    company_name: String(row.company_name ?? ""),
    address: String(row.address ?? ""),
    lat: num(row.lat),
    lng: num(row.lng),
    length_in: num(row.length_in),
    width_in: num(row.width_in),
    depth_in: num(row.depth_in),
    max_weight_lbs: num(row.max_weight_lbs),
    quantity: Number(row.quantity ?? 0),
    available_from: dateOnly(row.available_from),
    available_until: dateOnly(row.available_until),
    time_slots: slots,
    user_rate_per_hour: userRate,
  };
  const storage: PitStopStorage = {
    id: Number(row.id),
    owner_user_id: Number(row.owner_user_id),
    owner_name: String(row.owner_name ?? ""),
    owner_email: row.owner_email ? String(row.owner_email) : null,
    ...base,
    temperature,
    system_rate_override: override,
    system_rate_per_hour: systemRate,
    use_system_rate: useSystem,
    effective_rate_per_hour: useSystem ? systemRate : userRate,
    rate_source: useSystem ? "system" : "user",
    status: String(row.status) as StorageStatus,
    review_note: row.review_note ? String(row.review_note) : null,
    reviewed_at: iso(row.reviewed_at),
    submitted_at: iso(row.submitted_at),
    created_at: iso(row.created_at)!,
    updated_at: iso(row.updated_at)!,
    missing_fields: missingStorageFields(base),
    open_now: false,
  };
  storage.open_now = storage.status === "approved" && isStorageOpenAt(storage, now, settings.slot_hours);
  return storage;
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

async function loadStorage(id: number): Promise<PitStopStorage> {
  const result = await pool.query(`${SELECT_STORAGE} WHERE s.id = $1`, [id]);
  if (!result.rows[0]) throw new PitStopError("Storage box not found", 404);
  return toStorage(result.rows[0], await getMdtmsSettings());
}

async function assertProvider(userId: number): Promise<void> {
  if (!(await userHasRole(userId, "pitstop"))) {
    throw new PitStopError("Join as a Pit-Stop Storage Provider to manage storage boxes", 403);
  }
}

async function assertOwner(id: number, userId: number): Promise<PitStopStorage> {
  const storage = await loadStorage(id);
  if (storage.owner_user_id !== userId) throw new PitStopError("Storage box not found", 404);
  return storage;
}

function cleanSlots(slots: TimeSlot[] | undefined): TimeSlot[] | undefined {
  if (!slots) return undefined;
  const unique = [...new Set(slots)].filter((slot) => (TIME_SLOTS as readonly string[]).includes(slot));
  return unique.includes("anytime") ? ["anytime"] : unique;
}

function validateDates(from: string | null | undefined, until: string | null | undefined): void {
  if (from && until && until < from) {
    throw new PitStopError("The last available date must be on or after the first");
  }
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export async function listMyStorages(userId: number): Promise<PitStopStorage[]> {
  const settings = await getMdtmsSettings();
  const result = await pool.query(
    `${SELECT_STORAGE} WHERE s.owner_user_id = $1 ORDER BY s.created_at DESC`,
    [userId]
  );
  return result.rows.map((row) => toStorage(row, settings));
}

export async function getStorageForViewer(
  id: number,
  viewer: { userId: number; role: string }
): Promise<PitStopStorage> {
  const storage = await loadStorage(id);
  if (viewer.role === "admin" || storage.owner_user_id === viewer.userId) return storage;
  if (storage.status !== "approved") throw new PitStopError("Storage box not found", 404);
  return { ...storage, owner_email: null, review_note: null };
}

export async function createStorage(userId: number, input: StorageInput): Promise<PitStopStorage> {
  await assertProvider(userId);
  validateDates(input.available_from, input.available_until);
  const owner = await pool.query(`SELECT company_name, full_name FROM users WHERE id = $1`, [userId]);
  const defaultCompany = String(owner.rows[0]?.company_name || owner.rows[0]?.full_name || "");
  const result = await pool.query(
    `INSERT INTO pitstop_storages (
       owner_user_id, name, company_name, address, lat, lng,
       length_in, width_in, depth_in, max_weight_lbs, quantity, temperature,
       available_from, available_until, time_slots, user_rate_per_hour
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     RETURNING id`,
    [
      userId,
      input.name?.trim() ?? "",
      input.company_name?.trim() || defaultCompany,
      input.address?.trim() ?? "",
      input.lat ?? null,
      input.lng ?? null,
      input.length_in ?? null,
      input.width_in ?? null,
      input.depth_in ?? null,
      input.max_weight_lbs ?? null,
      input.quantity ?? 1,
      input.temperature ?? "normal",
      input.available_from ?? null,
      input.available_until ?? null,
      cleanSlots(input.time_slots) ?? ["anytime"],
      input.user_rate_per_hour ?? null,
    ]
  );
  return loadStorage(Number(result.rows[0].id));
}

const COLUMN_FOR: Record<keyof StorageInput, string> = {
  name: "name",
  company_name: "company_name",
  address: "address",
  lat: "lat",
  lng: "lng",
  length_in: "length_in",
  width_in: "width_in",
  depth_in: "depth_in",
  max_weight_lbs: "max_weight_lbs",
  quantity: "quantity",
  temperature: "temperature",
  available_from: "available_from",
  available_until: "available_until",
  time_slots: "time_slots",
  user_rate_per_hour: "user_rate_per_hour",
};

export async function updateStorage(
  id: number,
  userId: number,
  input: StorageInput
): Promise<PitStopStorage> {
  const current = await assertOwner(id, userId);
  const patch: StorageInput = { ...input };
  if (patch.time_slots) patch.time_slots = cleanSlots(patch.time_slots);
  for (const key of ["name", "company_name", "address"] as const) {
    if (typeof patch[key] === "string") patch[key] = patch[key]!.trim();
  }
  validateDates(
    patch.available_from !== undefined ? patch.available_from : current.available_from,
    patch.available_until !== undefined ? patch.available_until : current.available_until
  );

  const sets: string[] = [];
  const values: unknown[] = [];
  let needsReview = false;
  for (const key of Object.keys(COLUMN_FOR) as (keyof StorageInput)[]) {
    if (patch[key] === undefined) continue;
    values.push(patch[key]);
    sets.push(`${COLUMN_FOR[key]} = $${values.length}`);
    const before = current[key as keyof PitStopStorage];
    if (REVIEWED_FIELDS.includes(key) && before !== patch[key]) needsReview = true;
  }
  if (sets.length === 0) return current;

  const backToReview = current.status === "approved" && needsReview;
  if (backToReview) sets.push(`status = 'pending'`, `submitted_at = NOW()`);
  values.push(id);
  await pool.query(
    `UPDATE pitstop_storages SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $${values.length}`,
    values
  );
  const updated = await loadStorage(id);
  if (backToReview) await notifyAdminsOfReview(updated, "was changed and needs a new review");
  return updated;
}

export async function submitStorage(id: number, userId: number): Promise<PitStopStorage> {
  const current = await assertOwner(id, userId);
  if (current.status === "approved" || current.status === "pending") return current;
  if (current.status === "suspended") {
    throw new PitStopError("This storage box is suspended. Contact the System Admin.", 409);
  }
  if (current.missing_fields.length > 0) {
    throw new PitStopError(
      `Finish these before submitting: ${current.missing_fields.join(", ")}`,
      422
    );
  }
  await pool.query(
    `UPDATE pitstop_storages
     SET status = 'pending', submitted_at = NOW(), review_note = NULL, updated_at = NOW()
     WHERE id = $1`,
    [id]
  );
  const updated = await loadStorage(id);
  await notifyAdminsOfReview(updated, "is waiting for approval");
  return updated;
}

export async function deleteStorage(id: number, userId: number): Promise<void> {
  await assertOwner(id, userId);
  await pool.query(`DELETE FROM pitstop_storages WHERE id = $1`, [id]);
}

async function notifyAdminsOfReview(storage: PitStopStorage, what: string): Promise<void> {
  try {
    await notifyUsers({
      user_ids: await listAdminUserIds(),
      type: "pitstop_review",
      title: "Pit-Stop storage to review",
      body: `${storage.name || "A storage box"} (${storage.company_name}) ${what}.`,
      link: `/admin/pitstops?storage=${storage.id}`,
    });
  } catch (err) {
    console.error("[pitstop] admin notification failed:", err);
  }
}

// ---------------------------------------------------------------------------
// Finding storage (drivers, sellers, admin)
// ---------------------------------------------------------------------------

export interface StorageSearch {
  lat?: number;
  lng?: number;
  radius_km?: number;
  temperature?: Temperature;
  min_weight_lbs?: number;
  open_now?: boolean;
  slot?: TimeSlot;
  limit?: number;
}

export async function searchApprovedStorages(search: StorageSearch): Promise<PitStopStorage[]> {
  const settings = await getMdtmsSettings();
  const values: unknown[] = [];
  const where = [`s.status = 'approved'`, `s.lat IS NOT NULL`, `s.lng IS NOT NULL`, `s.quantity > 0`];
  where.push(`(s.available_until IS NULL OR s.available_until >= CURRENT_DATE)`);
  // A suspended Pit-Stop owner cannot sign in to check a package in or release it.
  where.push(`u.is_active`);
  where.push(`NOT ${await payoutBlockedSql("s.owner_user_id")}`);
  if (search.temperature) {
    values.push(search.temperature);
    where.push(`s.temperature = $${values.length}`);
  }
  if (search.min_weight_lbs) {
    values.push(search.min_weight_lbs);
    where.push(`s.max_weight_lbs >= $${values.length}`);
  }
  if (search.slot && search.slot !== "anytime") {
    values.push(search.slot);
    where.push(`(s.time_slots && ARRAY[$${values.length}, 'anytime']::TEXT[])`);
  }
  const result = await pool.query(
    `${SELECT_STORAGE} WHERE ${where.join(" AND ")} ORDER BY s.id`,
    values
  );
  const now = new Date();
  let list = result.rows.map((row) => {
    const storage = toStorage(row, settings, now);
    return { ...storage, owner_email: null, review_note: null };
  });
  if (search.open_now) list = list.filter((storage) => storage.open_now);
  if (search.lat != null && search.lng != null) {
    for (const storage of list) {
      storage.distance_km =
        Math.round(haversineKm(search.lat, search.lng, storage.lat!, storage.lng!) * 100) / 100;
    }
    if (search.radius_km) list = list.filter((storage) => storage.distance_km! <= search.radius_km!);
    list.sort((a, b) => a.distance_km! - b.distance_km!);
  }
  return list.slice(0, Math.min(Math.max(search.limit ?? 100, 1), 500));
}

/** Nearest approved box to a point, preferring the requested temperature. */
export async function findNearestApprovedStorage(input: {
  lat: number;
  lng: number;
  radius_km?: number;
  temperature?: Temperature;
}): Promise<PitStopStorage | null> {
  const radius = input.radius_km ?? 25;
  if (input.temperature) {
    const match = await searchApprovedStorages({
      lat: input.lat,
      lng: input.lng,
      radius_km: radius,
      temperature: input.temperature,
      limit: 1,
    });
    if (match[0]) return match[0];
  }
  const any = await searchApprovedStorages({ lat: input.lat, lng: input.lng, radius_km: radius, limit: 1 });
  return any[0] ?? null;
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

export async function adminListStorages(filter: {
  status?: StorageStatus;
  owner_user_id?: number;
  q?: string;
}): Promise<PitStopStorage[]> {
  const settings = await getMdtmsSettings();
  const values: unknown[] = [];
  const where: string[] = [];
  if (filter.status) {
    values.push(filter.status);
    where.push(`s.status = $${values.length}`);
  }
  if (filter.owner_user_id) {
    values.push(filter.owner_user_id);
    where.push(`s.owner_user_id = $${values.length}`);
  }
  if (filter.q?.trim()) {
    values.push(`%${filter.q.trim()}%`);
    const p = `$${values.length}`;
    where.push(
      `(s.name ILIKE ${p} OR s.company_name ILIKE ${p} OR s.address ILIKE ${p} OR u.full_name ILIKE ${p} OR u.email ILIKE ${p})`
    );
  }
  const result = await pool.query(
    `${SELECT_STORAGE}
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY CASE s.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 WHEN 'suspended' THEN 2
                            WHEN 'rejected' THEN 3 ELSE 4 END,
              s.updated_at DESC`,
    values
  );
  return result.rows.map((row) => toStorage(row, settings));
}

export async function adminUpdateStorageRates(
  id: number,
  input: { system_rate_per_hour?: number | null; use_system_rate?: boolean }
): Promise<PitStopStorage> {
  await loadStorage(id);
  const sets: string[] = [];
  const values: unknown[] = [];
  if (input.system_rate_per_hour !== undefined) {
    values.push(input.system_rate_per_hour);
    sets.push(`system_rate_per_hour = $${values.length}`);
  }
  if (input.use_system_rate !== undefined) {
    values.push(input.use_system_rate);
    sets.push(`use_system_rate = $${values.length}`);
  }
  if (sets.length === 0) throw new PitStopError("Nothing to update");
  values.push(id);
  await pool.query(
    `UPDATE pitstop_storages SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $${values.length}`,
    values
  );
  return loadStorage(id);
}

export type ReviewAction = "approve" | "reject" | "suspend" | "reinstate";

const REVIEW_TARGET: Record<ReviewAction, { from: StorageStatus[]; to: StorageStatus; verb: string }> = {
  approve: { from: ["pending", "rejected"], to: "approved", verb: "approved" },
  reject: { from: ["pending"], to: "rejected", verb: "rejected" },
  suspend: { from: ["approved"], to: "suspended", verb: "suspended" },
  reinstate: { from: ["suspended"], to: "approved", verb: "reinstated" },
};

export async function adminReviewStorage(
  id: number,
  adminId: number,
  action: ReviewAction,
  note?: string
): Promise<PitStopStorage> {
  const storage = await loadStorage(id);
  const rule = REVIEW_TARGET[action];
  if (!rule.from.includes(storage.status)) {
    throw new PitStopError(`A ${storage.status} storage box cannot be ${rule.verb}`, 409);
  }
  if (rule.to === "approved" && storage.missing_fields.length > 0) {
    throw new PitStopError(
      `This box is missing: ${storage.missing_fields.join(", ")}`,
      422
    );
  }
  if ((action === "reject" || action === "suspend") && !note?.trim()) {
    throw new PitStopError("Give the provider a reason");
  }
  await pool.query(
    `UPDATE pitstop_storages
     SET status = $2, review_note = $3, reviewed_by = $4, reviewed_at = NOW(), updated_at = NOW()
     WHERE id = $1`,
    [id, rule.to, note?.trim() || null, adminId]
  );
  const updated = await loadStorage(id);
  try {
    await notifyUsers({
      user_ids: [updated.owner_user_id],
      type: "pitstop_status",
      title: `Storage box ${rule.verb}`,
      body: note?.trim()
        ? `${updated.name} was ${rule.verb}: ${note.trim()}`
        : `${updated.name} was ${rule.verb} by the System Admin.`,
      link: `/pitstop/${updated.id}`,
    });
  } catch (err) {
    console.error("[pitstop] owner notification failed:", err);
  }
  return updated;
}

/** Counts for the provider dashboard. */
export async function providerStorageSummary(userId: number): Promise<Record<StorageStatus | "total", number>> {
  const result = await pool.query(
    `SELECT status, COUNT(*)::int AS c FROM pitstop_storages WHERE owner_user_id = $1 GROUP BY status`,
    [userId]
  );
  const counts = { total: 0, draft: 0, pending: 0, approved: 0, rejected: 0, suspended: 0 };
  for (const row of result.rows) {
    counts[String(row.status) as StorageStatus] = Number(row.c);
    counts.total += Number(row.c);
  }
  return counts;
}
