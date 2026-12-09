import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ensureLandMaskLoaded } from "./landMask.service";
import { computeSeaRoute } from "./seaRoute.service";

const portMiami = { lat: 25.7781, lng: -80.1794 };
const portOfKingston = { lat: 17.966, lng: -76.832 };
// Two airports: what a zone switched from air to sea used to keep.
const torontoPearson = { lat: 43.6777, lng: -79.6248 };
const montrealTrudeau = { lat: 45.4706, lng: -73.7408 };

function km(a: { lat: number; lng: number }, [lat, lng]: [number, number]): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(lat * rad) * Math.sin(((lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

describe("computeSeaRoute", () => {
  // Load the land polygons first so the timings below are the search alone.
  before(() => ensureLandMaskLoaded());

  it("follows the sea from one port to the other", () => {
    const route = computeSeaRoute(portMiami, portOfKingston);
    assert.ok(route && route.length > 2, "expected a path with detours, not a straight line");
    assert.ok(km(portMiami, route[0]) < 25, "starts at PortMiami");
    assert.ok(km(portOfKingston, route[route.length - 1]) < 25, "ends at the Port of Kingston");
  });

  it("answers a pair it has already searched from memory", () => {
    const first = computeSeaRoute(portMiami, portOfKingston);
    // A budget already spent would stop any new search at once.
    assert.deepEqual(computeSeaRoute(portMiami, portOfKingston, -1), first);
  });

  it("gives up on inland terminals once its time is spent", () => {
    const started = Date.now();
    assert.equal(computeSeaRoute(torontoPearson, montrealTrudeau, 500), null);
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  });
});
