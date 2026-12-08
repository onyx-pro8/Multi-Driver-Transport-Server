import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  fitsDimensions,
  packageRequirementsFromOrder,
  parseTimeSlots,
  zoneCapabilityIssues,
  type ZoneCapability,
} from "./zoneCapability.service";

const zone: ZoneCapability = {
  time_slots: ["morning"],
  cooler_available: false,
  max_length_in: 30,
  max_width_in: 20,
  max_depth_in: 20,
  max_weight_lbs: 20,
};

describe("zone capability", () => {
  it("lets a package turn to fit", () => {
    assert.equal(fitsDimensions([18, 28, 19], [30, 20, 20]), true);
    assert.equal(fitsDimensions([18, 35, 10], [30, 20, 20]), false);
    assert.equal(fitsDimensions([18, 35, 10], [null, 20, 20]), true);
    assert.equal(fitsDimensions([null, 35, 10], [30, 20, 20]), true);
  });

  it("explains why a zone can't carry a shipment", () => {
    assert.deepEqual(zoneCapabilityIssues(zone, undefined), []);
    assert.deepEqual(zoneCapabilityIssues(zone, { weight_lbs: 10, slot: "morning" }), []);
    assert.equal(zoneCapabilityIssues(zone, { weight_lbs: 25 }).length, 1);
    assert.deepEqual(zoneCapabilityIssues(zone, { temperature: "frozen" }), ["Needs a storage cooler"]);
    assert.deepEqual(zoneCapabilityIssues({ ...zone, cooler_available: true }, { temperature: "frozen" }), []);
    assert.deepEqual(zoneCapabilityIssues(zone, { slot: "evening" }), ["Not driving in the evening slot"]);
    assert.deepEqual(zoneCapabilityIssues({ ...zone, time_slots: ["anytime"] }, { slot: "evening" }), []);
  });

  it("reads the largest package from an order", () => {
    const req = packageRequirementsFromOrder({
      packages: JSON.stringify([
        { weight_lbs: 4, package_length: 10, package_width: 30, package_height: 5 },
        { weight_lbs: 12, package_length: 12, package_width: 12, package_height: 12 },
      ]),
      temperature: "chilled",
      delivery_slot: "noon",
    });
    assert.deepEqual(req, {
      weight_lbs: 12,
      length_in: 30,
      width_in: 12,
      height_in: 12,
      temperature: "chilled",
      slot: "noon",
    });
    const plain = packageRequirementsFromOrder({ weight_lbs: "3", package_length: 5, package_width: 4, package_height: 3 });
    assert.equal(plain.weight_lbs, 3);
    assert.equal(plain.temperature, null);
    assert.equal(plain.slot, null);
  });

  it("parses stored time slots", () => {
    assert.deepEqual(parseTimeSlots("{morning,noon}"), ["morning", "noon"]);
    assert.deepEqual(parseTimeSlots([]), ["anytime"]);
    assert.deepEqual(parseTimeSlots(["bogus"]), ["anytime"]);
  });
});
