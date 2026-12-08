import { pool } from "../database";
import {
  CLOCK_SLOTS,
  MDTMS_SETTINGS_DEFAULTS,
  TEMPERATURES,
  clockToMinutes,
  type MdtmsSettings,
} from "../models/mdtms.model";

const KEY = "mdtms_settings";
const CACHE_TTL_MS = 30_000;
let cache: { value: MdtmsSettings; loadedAt: number } | null = null;

export class SettingsError extends Error {
  status = 400;
}

function merge(raw: unknown): MdtmsSettings {
  const base: MdtmsSettings = JSON.parse(JSON.stringify(MDTMS_SETTINGS_DEFAULTS));
  if (!raw || typeof raw !== "object") return base;
  const input = raw as Partial<MdtmsSettings>;
  for (const slot of CLOCK_SLOTS) {
    const hours = input.slot_hours?.[slot];
    if (hours && clockToMinutes(hours.start) != null && clockToMinutes(hours.end) != null) {
      base.slot_hours[slot] = { start: hours.start, end: hours.end };
    }
  }
  for (const temp of TEMPERATURES) {
    const rate = Number(input.storage_base_rates?.[temp]);
    if (Number.isFinite(rate) && rate >= 0) base.storage_base_rates[temp] = rate;
  }
  const timeout = Number(input.response_timeout_minutes);
  if (Number.isFinite(timeout) && timeout >= 1) base.response_timeout_minutes = Math.round(timeout);
  const notice = Number(input.transfer_notice_minutes);
  if (Number.isFinite(notice) && notice >= 1) base.transfer_notice_minutes = Math.round(notice);
  return base;
}

export function clearMdtmsSettingsCache(): void {
  cache = null;
}

export async function getMdtmsSettings(): Promise<MdtmsSettings> {
  if (cache && Date.now() - cache.loadedAt < CACHE_TTL_MS) return cache.value;
  let raw: unknown = null;
  try {
    const result = await pool.query(`SELECT value FROM system_settings WHERE key = $1`, [KEY]);
    if (result.rows[0]?.value) raw = JSON.parse(String(result.rows[0].value));
  } catch {
    raw = null;
  }
  const value = merge(raw);
  cache = { value, loadedAt: Date.now() };
  return value;
}

export type MdtmsSettingsPatch = {
  slot_hours?: Partial<MdtmsSettings["slot_hours"]>;
  storage_base_rates?: Partial<MdtmsSettings["storage_base_rates"]>;
  response_timeout_minutes?: number;
  transfer_notice_minutes?: number;
};

export async function updateMdtmsSettings(patch: MdtmsSettingsPatch): Promise<MdtmsSettings> {
  const current = await getMdtmsSettings();
  const next: MdtmsSettings = {
    slot_hours: { ...current.slot_hours, ...(patch.slot_hours ?? {}) } as MdtmsSettings["slot_hours"],
    storage_base_rates: {
      ...current.storage_base_rates,
      ...(patch.storage_base_rates ?? {}),
    } as MdtmsSettings["storage_base_rates"],
    response_timeout_minutes: patch.response_timeout_minutes ?? current.response_timeout_minutes,
    transfer_notice_minutes: patch.transfer_notice_minutes ?? current.transfer_notice_minutes,
  };
  for (const slot of CLOCK_SLOTS) {
    const { start, end } = next.slot_hours[slot];
    if (clockToMinutes(start) == null || clockToMinutes(end) == null) {
      throw new SettingsError(`Slot "${slot}" needs times as HH:MM`);
    }
  }
  await pool.query(
    `INSERT INTO system_settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [KEY, JSON.stringify(next)]
  );
  clearMdtmsSettingsCache();
  return getMdtmsSettings();
}
