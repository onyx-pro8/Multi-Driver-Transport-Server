import type { TimeSlot } from "./mdtms.model";
import type { Currency } from "./currency.model";
import type { TransportMode } from "./transportMode.model";
import type { SchedulePattern } from "./zoneSchedule.model";
import type { ZonePricingMode } from "./pricingRegion.model";

export interface LatLngPoint {
  lat: number;
  lng: number;
}

/** A named terminal hub (airport or port) with coordinates. */
export interface HubTerminal {
  name: string;
  lat: number;
  lng: number;
}

export interface DriverZoneRow {
  id: number;
  owner_user_id: number;
  driver_name: string;
  zone_name: string;
  resolution: number;
  h3_cells: string[];
  transport_mode: TransportMode;
  boundary: LatLngPoint[] | null;
  /** Departure terminal — required for air/sea routes. */
  departure_hub: HubTerminal | null;
  /** Arrival terminal — required for air/sea routes. */
  arrival_hub: HubTerminal | null;
  departure_time: string | null;
  arrival_time: string | null;
  /** Calendar date the zone/route operates (YYYY-MM-DD). @deprecated use operation_start_date */
  operation_date: string | null;
  operation_start_date: string | null;
  operation_end_date: string | null;
  schedule_pattern: SchedulePattern;
  weekday_start: number | null;
  weekday_end: number | null;
  month_day_start: number | null;
  month_day_end: number | null;
  /** Land zones — operating window start (HH:MM). */
  operating_start_time: string | null;
  /** Land zones — operating window end (HH:MM). */
  operating_end_time: string | null;
  /** Milestone 5 — per-zone pricing rules (all nullable; null = not set). */
  base_fee: number | null;
  cost_per_km: number | null;
  cost_per_hour: number | null;
  cost_per_h3_cell: number | null;
  cost_per_kg: number | null;
  cost_per_volume_unit: number | null;
  time_of_day_factor: number | null;
  minimum_fee: number | null;
  currency: Currency;
  /** system = auto-calculate from rates; manual = transporter quotes per route. */
  pricing_mode: ZonePricingMode;
  pricing_region_id: number | null;
  available: boolean;
  trust_payment_forwarder: boolean;
  /** Draft zone settings. */
  time_slots: TimeSlot[];
  cooler_available: boolean;
  max_length_in: number | null;
  max_width_in: number | null;
  max_depth_in: number | null;
  max_weight_lbs: number | null;
  pitstop_storage_id: number | null;
  pitstop_auto: boolean;
  pitstop: ZonePitStop | null;
  created_at: Date;
  updated_at: Date;
}

/** The Pit-Stop where this zone's driver hands packages over. */
export interface ZonePitStop {
  id: number;
  name: string;
  company_name: string;
  address: string;
  lat: number | null;
  lng: number | null;
  temperature: string;
  status: string;
}

export interface ZoneRateFields {
  base_fee?: number | null;
  cost_per_km?: number | null;
  cost_per_hour?: number | null;
  cost_per_h3_cell?: number | null;
  cost_per_kg?: number | null;
  cost_per_volume_unit?: number | null;
  time_of_day_factor?: number | null;
  minimum_fee?: number | null;
}

export interface DriverZoneCreateInput {
  owner_user_id: number;
  driver_name: string;
  zone_name: string;
  resolution: number;
  h3_cells: string[];
  transport_mode: TransportMode;
  boundary?: LatLngPoint[] | null;
  departure_hub?: HubTerminal | null;
  arrival_hub?: HubTerminal | null;
  departure_time?: string | null;
  arrival_time?: string | null;
  operation_date?: string | null;
  operation_start_date?: string | null;
  operation_end_date?: string | null;
  schedule_pattern?: SchedulePattern;
  weekday_start?: number | null;
  weekday_end?: number | null;
  month_day_start?: number | null;
  month_day_end?: number | null;
  operating_start_time?: string | null;
  operating_end_time?: string | null;
  base_fee?: number | null;
  cost_per_km?: number | null;
  cost_per_hour?: number | null;
  cost_per_h3_cell?: number | null;
  cost_per_kg?: number | null;
  cost_per_volume_unit?: number | null;
  time_of_day_factor?: number | null;
  minimum_fee?: number | null;
  currency: Currency;
  pricing_mode?: ZonePricingMode;
  pricing_region_id?: number | null;
  available: boolean;
  trust_payment_forwarder: boolean;
}

export interface DriverZoneUpdateInput {
  driver_name?: string;
  zone_name?: string;
  resolution?: number;
  h3_cells?: string[];
  transport_mode?: TransportMode;
  boundary?: LatLngPoint[] | null;
  departure_hub?: HubTerminal | null;
  arrival_hub?: HubTerminal | null;
  departure_time?: string | null;
  arrival_time?: string | null;
  operation_date?: string | null;
  operation_start_date?: string | null;
  operation_end_date?: string | null;
  schedule_pattern?: SchedulePattern;
  weekday_start?: number | null;
  weekday_end?: number | null;
  month_day_start?: number | null;
  month_day_end?: number | null;
  operating_start_time?: string | null;
  operating_end_time?: string | null;
  base_fee?: number | null;
  cost_per_km?: number | null;
  cost_per_hour?: number | null;
  cost_per_h3_cell?: number | null;
  cost_per_kg?: number | null;
  cost_per_volume_unit?: number | null;
  time_of_day_factor?: number | null;
  minimum_fee?: number | null;
  currency?: Currency;
  pricing_mode?: ZonePricingMode;
  pricing_region_id?: number | null;
  available?: boolean;
  trust_payment_forwarder?: boolean;
}
