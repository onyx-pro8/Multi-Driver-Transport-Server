/* eslint-disable @typescript-eslint/no-require-imports */
import {
  findNearestWater,
  isOnLandCoarse,
  segmentCrossesLand,
  type LatLng,
} from "./landMask.service";
import {
  mergePaths,
  repairLandCrossings,
  routeOnWaterGrid,
  routeWaterSegment,
  WaterRouteTimeout,
} from "./waterGridRouter.service";

export type { LatLng };

const searoute = require("searoute-js") as (
  origin: GeoFeature,
  destination: GeoFeature,
  units?: string
) => GeoLineString | null;

interface GeoFeature {
  type: "Feature";
  properties: Record<string, unknown>;
  geometry: { type: "Point"; coordinates: [number, number] };
}

interface GeoLineString {
  geometry?: { coordinates: [number, number][] };
}

function point(p: LatLng): GeoFeature {
  return {
    type: "Feature",
    properties: {},
    geometry: { type: "Point", coordinates: [p.lng, p.lat] },
  };
}

function toLeaflet(coords: LatLng[]): [number, number][] {
  return coords.map((p) => [p.lat, p.lng]);
}

function searouteMiddle(departure: LatLng, arrival: LatLng): LatLng[] | null {
  // searoute-js prints stray debug numbers via console.log on every call;
  // silence them for the duration of the routing call only.
  const originalLog = console.log;
  console.log = () => {};
  let route: GeoLineString | null;
  try {
    route = searoute(point(departure), point(arrival));
  } finally {
    console.log = originalLog;
  }
  const coords = route?.geometry?.coordinates;
  if (!coords || coords.length < 2) return null;
  return coords.map(([lng, lat]) => ({ lat, lng }));
}

/** Keep only open-water nodes from the marine network (coarse land mask). */
function offshoreWaypoints(points: LatLng[]): LatLng[] {
  return points.filter((p) => !isOnLandCoarse(p));
}

/** Rebuild a polyline so every segment is water-safe (A* detour when needed). */
function rebuildWaterPath(points: LatLng[], deadline: number): LatLng[] {
  if (points.length < 2) return points;
  const out: LatLng[] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const from = out[out.length - 1];
    const to = points[i];
    if (!segmentCrossesLand(from, to)) {
      out.push(to);
      continue;
    }
    const detour = routeOnWaterGrid(from, to, deadline);
    if (detour && detour.length >= 2) {
      for (let j = 1; j < detour.length; j++) out.push(detour[j]);
    } else {
      out.push(to);
    }
  }
  return out;
}

/**
 * How long one sea route may search before its callers fall back to a straight
 * line. Most port pairs take well under a second and a crossing as long as
 * Shanghai to Los Angeles about five, so this only stops runaway searches.
 */
const SEA_ROUTE_BUDGET_MS = 10_000;
const SEA_ROUTE_CACHE_SIZE = 300;
/** Recent routes, null ones included, so each pair of terminals is searched once. */
const seaRouteCache = new Map<string, [number, number][] | null>();

/**
 * Maritime path as Leaflet `[lat, lng]` tuples, or null when there is none.
 *
 * The search is synchronous and runs on the API's only thread. Terminals far
 * inland, such as two airports left on a zone switched to sea, can keep it
 * detouring for hours until the process runs out of memory, so it stops after
 * `budgetMs` and returns null; the map then draws a straight line and pricing
 * uses the great-circle distance.
 */
export function computeSeaRoute(
  departure: LatLng,
  arrival: LatLng,
  budgetMs = SEA_ROUTE_BUDGET_MS
): [number, number][] | null {
  const key = [departure.lat, departure.lng, arrival.lat, arrival.lng].map((n) => n.toFixed(4)).join(",");
  const cached = seaRouteCache.get(key);
  if (cached !== undefined) return cached;
  let path: [number, number][] | null;
  try {
    path = searchSeaRoute(departure, arrival, Date.now() + budgetMs);
  } catch (err) {
    if (!(err instanceof WaterRouteTimeout)) throw err;
    path = null;
  }
  if (seaRouteCache.size >= SEA_ROUTE_CACHE_SIZE) {
    const oldest = seaRouteCache.keys().next();
    if (!oldest.done) seaRouteCache.delete(oldest.value);
  }
  seaRouteCache.set(key, path);
  return path;
}

/**
 * 1. Open-sea backbone from searoute-js (offshore nodes only).
 * 2. Each backbone segment validated / detoured with water-grid A*.
 * 3. Port anchors snapped to nearest open water (never stitch inland coords).
 * 4. Final land-crossing repair pass.
 * Throws WaterRouteTimeout once `deadline` has passed.
 */
function searchSeaRoute(departure: LatLng, arrival: LatLng, deadline: number): [number, number][] | null {
  const middle = searouteMiddle(departure, arrival);
  if (!middle || middle.length < 2) return null;

  // Coarse land polygons treat coasts/estuaries as land. Use only nodes that
  // fall on open water, then A*-connect them. Falls back to full middle if
  // the route never leaves the coastal mask (rare for ocean hops).
  const offshore = offshoreWaypoints(middle);
  let core =
    offshore.length >= 2
      ? rebuildWaterPath(offshore, deadline)
      : rebuildWaterPath(middle, deadline);

  core = repairLandCrossings(core, deadline);
  if (core.length < 2) return null;

  const depAnchor = isOnLandCoarse(departure)
    ? findNearestWater(departure) ?? findNearestWater(departure, 4.0, 0.04)
    : departure;
  const arrAnchor = isOnLandCoarse(arrival)
    ? findNearestWater(arrival) ?? findNearestWater(arrival, 4.0, 0.04)
    : arrival;

  const segments: LatLng[][] = [core];

  if (depAnchor) {
    const head = routeWaterSegment(depAnchor, core[0], deadline);
    if (head && head.length >= 2) segments.unshift(head);
  }

  if (arrAnchor) {
    const tail = routeWaterSegment(core[core.length - 1], arrAnchor, deadline);
    if (tail && tail.length >= 2) segments.push(tail);
  }

  let path = mergePaths(segments);
  for (let pass = 0; pass < 4; pass++) {
    path = repairLandCrossings(path, deadline);
    if (!pathHasLandCrossings(path)) break;
  }

  if (path.length < 2) return null;
  return toLeaflet(path);
}

function pathHasLandCrossings(path: LatLng[]): boolean {
  for (let i = 1; i < path.length; i++) {
    if (segmentCrossesLand(path[i - 1], path[i])) return true;
  }
  return false;
}

function roundKm(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Great-circle distance along a polyline (sum of segment haversines). */
export function polylineDistanceKm(points: LatLng[]): number | null {
  if (points.length < 2) return null;
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const R = 6371;
    const toRad = (d: number) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const lat1 = toRad(a.lat);
    const lat2 = toRad(b.lat);
    const h =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    total += R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  }
  return roundKm(total);
}

/** Maritime route length in km; falls back to great-circle when routing fails. */
export function computeSeaRouteDistanceKm(
  departure: LatLng,
  arrival: LatLng
): number | null {
  const path = computeSeaRoute(departure, arrival);
  if (path && path.length >= 2) {
    const km = polylineDistanceKm(path.map(([lat, lng]) => ({ lat, lng })));
    if (km != null && km > 0) return km;
  }
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(arrival.lat - departure.lat);
  const dLng = toRad(arrival.lng - departure.lng);
  const lat1 = toRad(departure.lat);
  const lat2 = toRad(arrival.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return roundKm(R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)));
}
