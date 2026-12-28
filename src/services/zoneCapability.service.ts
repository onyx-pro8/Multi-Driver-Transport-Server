import { cellToLatLng, latLngToCell } from "h3-js";
import { pool } from "../database";
import {
  TIME_SLOTS,
  slotsOverlap,
  type Temperature,
  type TimeSlot,
} from "../models/mdtms.model";
import { notifyUsers } from "./notification.service";
import { payoutBlockedSql } from "./payoutAccount.service";
import { searchApprovedStorages } from "./pitstop.service";

/**
 * What a driver zone can carry (Draft "Define transport zone") and which
 * Pit-Stop it hands packages over at.
 */
export interface ZoneCapability {
  time_slots: TimeSlot[];
  cooler_available: boolean;
  max_length_in: number | null;
  max_width_in: number | null;
  max_depth_in: number | null;
  max_weight_lbs: number | null;
}

/** What one shipment needs from every zone on its route. */
export interface PackageRequirements {
  /** All packages together: each driver carries the whole order on their leg. */
  weight_lbs?: number | null;
  /** The biggest package. */
  length_in?: number | null;
  width_in?: number | null;
  height_in?: number | null;
  temperature?: Temperature | null;
  slot?: TimeSlot | null;
}

export interface PitStopSummary {
  id: number;
  name: string;
  company_name: string;
  address: string;
  lat: number;
  lng: number;
  temperature: Temperature;
  status: string;
}

function num(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function parseTimeSlots(raw: unknown): TimeSlot[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.replace(/[{}]/g, "").split(",") : [];
  const slots = list
    .map((value) => String(value).trim())
    .filter((value): value is TimeSlot => (TIME_SLOTS as readonly string[]).includes(value));
  return slots.length ? slots : ["anytime"];
}

export function capabilityFromRow(row: Record<string, unknown>): ZoneCapability {
  return {
    time_slots: parseTimeSlots(row.time_slots),
    cooler_available: Boolean(row.cooler_available),
    max_length_in: num(row.max_length_in),
    max_width_in: num(row.max_width_in),
    max_depth_in: num(row.max_depth_in),
    max_weight_lbs: num(row.max_weight_lbs),
  };
}

/**
 * The weight of a whole order and the sides of its largest package.
 * Accepts an order response or a raw `orders` row (packages may be JSON text).
 */
export function packageRequirementsFromOrder(order: {
  packages?: unknown;
  weight_lbs?: unknown;
  package_length?: unknown;
  package_width?: unknown;
  package_height?: unknown;
  temperature?: unknown;
  delivery_slot?: unknown;
}): PackageRequirements {
  let packages: Record<string, unknown>[] = [];
  const raw = order.packages;
  if (Array.isArray(raw)) packages = raw as Record<string, unknown>[];
  else if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) packages = parsed;
    } catch {
      packages = [];
    }
  }
  const weights = packages.map((p) => (num(p.weight_lbs) ?? 0) * (num(p.count) ?? 1));
  const total = Math.round(weights.reduce((sum, n) => sum + n, 0) * 1000) / 1000;
  const sides = packages
    .map((p) => [num(p.package_length), num(p.package_width), num(p.package_height)])
    .filter((dims) => dims.every((n) => n != null)) as number[][];

  const weight = total > 0 ? total : num(order.weight_lbs);
  let length = num(order.package_length);
  let width = num(order.package_width);
  let height = num(order.package_height);
  if (sides.length) {
    const sorted = sides.map((dims) => [...dims].sort((a, b) => b - a));
    length = Math.max(...sorted.map((d) => d[0]));
    width = Math.max(...sorted.map((d) => d[1]));
    height = Math.max(...sorted.map((d) => d[2]));
  }
  const temperature =
    order.temperature === "chilled" || order.temperature === "frozen" || order.temperature === "normal"
      ? (order.temperature as Temperature)
      : null;
  const slot = (TIME_SLOTS as readonly string[]).includes(String(order.delivery_slot))
    ? (String(order.delivery_slot) as TimeSlot)
    : null;
  return { weight_lbs: weight, length_in: length, width_in: width, height_in: height, temperature, slot };
}

/** A box fits if, turned any way, each side is within the limit. */
export function fitsDimensions(
  pkg: [number | null | undefined, number | null | undefined, number | null | undefined],
  max: [number | null, number | null, number | null]
): boolean {
  if (max.some((n) => n == null) || pkg.some((n) => n == null)) return true;
  const p = (pkg as number[]).slice().sort((a, b) => b - a);
  const m = (max as number[]).slice().sort((a, b) => b - a);
  return p.every((side, i) => side <= m[i] + 1e-9);
}

/** Why a zone can't carry this shipment, to follow "can't take this order: "; empty when it can. */
export function zoneCapabilityIssues(zone: ZoneCapability, req: PackageRequirements | undefined): string[] {
  if (!req) return [];
  const issues: string[] = [];
  if (req.weight_lbs != null && zone.max_weight_lbs != null && req.weight_lbs > zone.max_weight_lbs) {
    issues.push(`it weighs ${req.weight_lbs} lb and this driver carries up to ${zone.max_weight_lbs} lb`);
  }
  if (
    !fitsDimensions(
      [req.length_in, req.width_in, req.height_in],
      [zone.max_length_in, zone.max_width_in, zone.max_depth_in]
    )
  ) {
    issues.push("a package is larger than this driver's maximum size");
  }
  if ((req.temperature === "chilled" || req.temperature === "frozen") && !zone.cooler_available) {
    issues.push("it needs a storage cooler");
  }
  if (req.slot && !slotsOverlap(zone.time_slots, [req.slot])) {
    issues.push(`this driver does not drive in the ${req.slot} slot`);
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Pit-Stop selection for zones
// ---------------------------------------------------------------------------

function centroidOfCells(cells: string[]): { lat: number; lng: number } | null {
  if (cells.length === 0) return null;
  let lat = 0;
  let lng = 0;
  const sample = cells.length > 400 ? cells.filter((_, i) => i % Math.ceil(cells.length / 400) === 0) : cells;
  for (const cell of sample) {
    const [cLat, cLng] = cellToLatLng(cell);
    lat += cLat;
    lng += cLng;
  }
  return { lat: lat / sample.length, lng: lng / sample.length };
}

function parseCells(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * The system's default Pit-Stop for a land zone: an approved box inside the
 * zone (nearest its middle), otherwise the nearest one within 25 km. Drivers
 * with a cooler get a chilled box when there is one.
 */
export async function pickDefaultPitstop(zone: {
  h3_cells: unknown;
  resolution: number;
  transport_mode: string | null;
  cooler_available: boolean;
}): Promise<number | null> {
  if (zone.transport_mode === "air" || zone.transport_mode === "sea") return null;
  const cells = parseCells(zone.h3_cells);
  const centre = centroidOfCells(cells);
  if (!centre) return null;
  const nearby = await searchApprovedStorages({ lat: centre.lat, lng: centre.lng, radius_km: 25, limit: 200 });
  if (nearby.length === 0) return null;
  const cellSet = new Set(cells.map((c) => c.toLowerCase()));
  const inside = nearby.filter((s) => {
    try {
      return cellSet.has(latLngToCell(s.lat!, s.lng!, zone.resolution).toLowerCase());
    } catch {
      return false;
    }
  });
  const pool_ = inside.length ? inside : nearby;
  if (zone.cooler_available) {
    const cold = pool_.find((s) => s.temperature !== "normal");
    if (cold) return cold.id;
  }
  return pool_[0].id;
}

export class ZoneSettingsError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export interface ZoneDraftSettingsInput {
  time_slots?: TimeSlot[];
  cooler_available?: boolean;
  max_length_in?: number | null;
  max_width_in?: number | null;
  max_depth_in?: number | null;
  max_weight_lbs?: number | null;
  pitstop_storage_id?: number | null;
  pitstop_auto?: boolean;
}

/** Check the chosen Pit-Stop before a zone is saved. */
export async function validateZoneDraftSettings(input: ZoneDraftSettingsInput): Promise<void> {
  if (input.pitstop_storage_id == null) return;
  const storage = await pool.query(`SELECT status FROM pitstop_storages WHERE id = $1`, [
    input.pitstop_storage_id,
  ]);
  if (!storage.rows[0]) throw new ZoneSettingsError("That Pit-Stop does not exist", 404);
  if (storage.rows[0].status !== "approved") {
    throw new ZoneSettingsError("Choose an approved Pit-Stop", 422);
  }
}

/** Save the Draft zone settings and resolve the zone's Pit-Stop. */
export async function applyZoneDraftSettings(zoneId: number, input: ZoneDraftSettingsInput): Promise<void> {
  const sets: string[] = [];
  const values: unknown[] = [];
  const push = (column: string, value: unknown) => {
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  };
  if (input.time_slots) {
    const slots = [...new Set(input.time_slots)];
    push("time_slots", slots.includes("anytime") || slots.length === 0 ? ["anytime"] : slots);
  }
  if (input.cooler_available !== undefined) push("cooler_available", input.cooler_available);
  for (const key of ["max_length_in", "max_width_in", "max_depth_in", "max_weight_lbs"] as const) {
    if (input[key] !== undefined) push(key, input[key]);
  }

  if (input.pitstop_storage_id != null) {
    await validateZoneDraftSettings(input);
    push("pitstop_storage_id", input.pitstop_storage_id);
    push("pitstop_auto", false);
  } else if (input.pitstop_auto === false && input.pitstop_storage_id === null) {
    // Driver chose "no Pit-Stop": hand over at the transfer cell.
    push("pitstop_storage_id", null);
    push("pitstop_auto", false);
  } else if (input.pitstop_auto === true) {
    push("pitstop_auto", true);
  }

  if (sets.length) {
    values.push(zoneId);
    await pool.query(
      `UPDATE driver_zones SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $${values.length}`,
      values
    );
  }
  await refreshZoneAutoPitstop(zoneId);
}

/** Recompute the default Pit-Stop of one zone when it is on "auto". */
export async function refreshZoneAutoPitstop(zoneId: number): Promise<void> {
  const result = await pool.query(
    `SELECT id, h3_cells, resolution, transport_mode, cooler_available, pitstop_auto
     FROM driver_zones WHERE id = $1`,
    [zoneId]
  );
  const zone = result.rows[0];
  if (!zone || !zone.pitstop_auto) return;
  const pick = await pickDefaultPitstop({
    h3_cells: zone.h3_cells,
    resolution: Number(zone.resolution),
    transport_mode: zone.transport_mode == null ? null : String(zone.transport_mode),
    cooler_available: Boolean(zone.cooler_available),
  });
  await pool.query(`UPDATE driver_zones SET pitstop_storage_id = $2 WHERE id = $1`, [zoneId, pick]);
}

/**
 * After a storage box is approved, suspended or removed: refresh every
 * "auto" zone, and tell drivers who picked a box that is no longer usable.
 */
export async function refreshPitstopAssignments(changedStorageId?: number): Promise<void> {
  const auto = await pool.query(`SELECT id FROM driver_zones WHERE pitstop_auto = TRUE`);
  for (const row of auto.rows) {
    try {
      await refreshZoneAutoPitstop(Number(row.id));
    } catch (err) {
      console.error("[pitstop] auto refresh failed for zone", row.id, err);
    }
  }
  if (changedStorageId == null) return;
  const manual = await pool.query(
    `SELECT z.id, z.zone_name, z.owner_user_id, s.status, s.name
     FROM driver_zones z
     JOIN pitstop_storages s ON s.id = z.pitstop_storage_id
     WHERE z.pitstop_auto = FALSE AND z.pitstop_storage_id = $1 AND s.status <> 'approved'`,
    [changedStorageId]
  );
  for (const row of manual.rows) {
    await notifyUsers({
      user_ids: [Number(row.owner_user_id)],
      type: "general",
      title: "Choose another Pit-Stop",
      body: `${row.name} is no longer available for your zone "${row.zone_name}". Packages will be handed over at the transfer point until you choose another Pit-Stop.`,
      link: `/driver-zones?zone=${row.id}`,
    });
  }
}

/**
 * Where drivers hand over between consecutive zones of a route: the outgoing
 * driver's Pit-Stop, else the incoming driver's, else none (transfer cell).
 * Returns one entry per handover (zone_ids.length - 1).
 */
export async function resolveHandoverPitstops(zoneIds: number[]): Promise<(PitStopSummary | null)[]> {
  if (zoneIds.length < 2) return [];
  const result = await pool.query(
    `SELECT z.id AS zone_id, s.id, s.name, s.company_name, s.address, s.lat, s.lng, s.temperature, s.status
     FROM driver_zones z
     LEFT JOIN pitstop_storages s ON s.id = z.pitstop_storage_id AND s.status = 'approved'
       AND EXISTS (SELECT 1 FROM users box_owner WHERE box_owner.id = s.owner_user_id AND box_owner.is_active)
       AND NOT ${await payoutBlockedSql("s.owner_user_id")}
     WHERE z.id = ANY($1::int[])`,
    [zoneIds]
  );
  const byZone = new Map<number, PitStopSummary | null>();
  for (const row of result.rows) {
    byZone.set(
      Number(row.zone_id),
      row.id == null
        ? null
        : {
            id: Number(row.id),
            name: String(row.name),
            company_name: String(row.company_name ?? ""),
            address: String(row.address ?? ""),
            lat: Number(row.lat),
            lng: Number(row.lng),
            temperature: String(row.temperature) as Temperature,
            status: String(row.status),
          }
    );
  }
  const handovers: (PitStopSummary | null)[] = [];
  for (let i = 0; i < zoneIds.length - 1; i++) {
    handovers.push(byZone.get(zoneIds[i]) ?? byZone.get(zoneIds[i + 1]) ?? null);
  }
  return handovers;
}
