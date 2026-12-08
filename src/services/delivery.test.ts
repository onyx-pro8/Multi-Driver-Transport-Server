import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { handoverStop, type ZoneHubs } from "./delivery.service";

// Miami by road, then by sea to Kingston, then by road to the buyer.
const hubs = new Map<number, ZoneHubs>([
  [
    7,
    {
      departure: { name: "PortMiami", lat: 25.7781, lng: -80.1794 },
      arrival: { name: "Port of Kingston", lat: 17.966, lng: -76.832 },
    },
  ],
  [6, { departure: null, arrival: null }],
  [8, { departure: null, arrival: null }],
]);
const modes = ["land", "sea", "land"] as const;
const zones = [6, 7, 8];
const cell = { lat: 25.79, lng: -80.2 };

describe("handoverStop", () => {
  it("hands a sea leg over at its departure port", () => {
    const stop = handoverStop(0, [...modes], zones, hubs, cell);
    assert.deepEqual(stop, { kind: "handover", label: "PortMiami", lat: 25.7781, lng: -80.1794, hub: "sea" });
  });

  it("hands a sea leg's load on at its arrival port", () => {
    const stop = handoverStop(1, [...modes], zones, hubs, cell);
    assert.deepEqual(stop, { kind: "handover", label: "Port of Kingston", lat: 17.966, lng: -76.832, hub: "sea" });
  });

  it("uses the transfer point between two road legs", () => {
    const stop = handoverStop(0, ["land", "land"], [1, 14], hubs, cell);
    assert.deepEqual(stop, { kind: "handover", label: "Hand-over 1", lat: 25.79, lng: -80.2, hub: null });
  });

  it("falls back to the transfer point when the port has no place", () => {
    const stop = handoverStop(0, ["land", "air"], [6, 8], hubs, null);
    assert.deepEqual(stop, { kind: "handover", label: "Hand-over 1", lat: null, lng: null, hub: null });
  });
});
