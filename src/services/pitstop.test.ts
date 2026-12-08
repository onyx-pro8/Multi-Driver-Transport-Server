import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MDTMS_SETTINGS_DEFAULTS,
  clockToMinutes,
  slotCoversMinute,
  slotsOverlap,
} from "../models/mdtms.model";
import { isStorageOpenAt, missingStorageFields } from "./pitstop.service";

const hours = MDTMS_SETTINGS_DEFAULTS.slot_hours;

describe("time slots", () => {
  it("reads clock times", () => {
    assert.equal(clockToMinutes("06:30"), 390);
    assert.equal(clockToMinutes("24:00"), 1440);
    assert.equal(clockToMinutes("25:00"), null);
    assert.equal(clockToMinutes("6pm"), null);
  });

  it("matches the default slot hours", () => {
    assert.equal(slotCoversMinute("morning", 6 * 60, hours), true);
    assert.equal(slotCoversMinute("morning", 12 * 60, hours), false);
    assert.equal(slotCoversMinute("noon", 12 * 60, hours), true);
    assert.equal(slotCoversMinute("evening", 21 * 60 + 59, hours), true);
    assert.equal(slotCoversMinute("evening", 22 * 60, hours), false);
    assert.equal(slotCoversMinute("anytime", 3 * 60, hours), true);
  });

  it("handles a slot that runs past midnight", () => {
    const late = { ...hours, evening: { start: "20:00", end: "02:00" } };
    assert.equal(slotCoversMinute("evening", 60, late), true);
    assert.equal(slotCoversMinute("evening", 3 * 60, late), false);
  });

  it("decides whether two slot lists can meet", () => {
    assert.equal(slotsOverlap(["morning"], ["evening"]), false);
    assert.equal(slotsOverlap(["morning", "noon"], ["noon"]), true);
    assert.equal(slotsOverlap(["anytime"], ["evening"]), true);
    assert.equal(slotsOverlap([], ["evening"]), true);
  });
});

describe("Pit-Stop storage rules", () => {
  const complete = {
    name: "Cold box",
    company_name: "Green Basket",
    address: "12 Market St",
    lat: 43.65,
    lng: -79.38,
    length_in: 24,
    width_in: 18,
    depth_in: 16,
    max_weight_lbs: 40,
    quantity: 2,
    available_from: "2026-01-01",
    time_slots: ["morning" as const],
    user_rate_per_hour: 0,
  };

  it("needs every Draft field before review", () => {
    assert.deepEqual(missingStorageFields(complete), []);
    assert.deepEqual(
      missingStorageFields({ ...complete, lat: null, depth_in: null, user_rate_per_hour: null }),
      ["location", "dimensions", "user_rate_per_hour"]
    );
    assert.deepEqual(missingStorageFields({ ...complete, quantity: 0, time_slots: [] }), [
      "quantity",
      "time_slots",
    ]);
  });

  it("is open only inside its dates and slots", () => {
    const box = { available_from: "2026-01-01", available_until: "2026-01-31", time_slots: complete.time_slots };
    assert.equal(isStorageOpenAt(box, new Date(2026, 0, 10, 9, 0), hours), true);
    assert.equal(isStorageOpenAt(box, new Date(2026, 0, 10, 13, 0), hours), false);
    assert.equal(isStorageOpenAt(box, new Date(2026, 1, 1, 9, 0), hours), false);
    assert.equal(isStorageOpenAt(box, new Date(2025, 11, 31, 9, 0), hours), false);
  });
});
