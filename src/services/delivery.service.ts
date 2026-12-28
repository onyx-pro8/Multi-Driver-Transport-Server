import { cellToLatLng, isValidCell } from "h3-js";
import { pool } from "../database";
import type { SegmentLegStatus } from "../models/routeConfirmation.model";
import type { TrackingStatus } from "../models/orderTracking.model";
import { isTransportMode, type TransportMode } from "../models/transportMode.model";
import type { OrderContext } from "./order.service";
import { packageNumber } from "./pitstopBooking.service";
import { productImageUrl } from "./product.service";
import { phaseLegDelivered } from "./segment_tracking.service";

/**
 * Track deliveries (Draft WP2): every order on a confirmed multi-driver route
 * that the viewer may follow, with its stops on the map, each leg and who
 * carries it, where the package is now and how far along it is. An order's own
 * page shows its routes the same way, in any status.
 */

export type DeliveryStage = "scheduled" | "on_the_way" | "delivered";
export type LegState = "waiting" | "carrying" | "done";
export type StopKind = "pickup" | "handover" | "pitstop" | "dropoff";
export type HubMode = Exclude<TransportMode, "land">;
export type RoutePurpose = "goods" | "payment";
export type RouteStatus = "pending" | "partially_confirmed" | "confirmed";

export interface DeliveryStop {
  kind: StopKind;
  label: string;
  lat: number | null;
  lng: number | null;
  /** Set when a sea or air leg starts or ends here: the stop is a port or an airport. */
  hub: HubMode | null;
  /** A Pit-Stop booked here in case the next driver is late; the package has not gone there. */
  backup_pitstop?: string | null;
}

export interface DeliveryLeg {
  index: number;
  driver_id: number;
  driver_name: string;
  state: LegState;
  /** How this leg travels, so the map can follow roads, sea lanes or a flight path. */
  mode: TransportMode;
  /**
   * Set when this driver agreed to drive outside their zone to close a gap no
   * zone covers (an accepted extension request): how far, and the extra fee.
   */
  extension: { km: number | null; fee: number | null } | null;
}

export interface TrackedDelivery {
  order_id: number;
  package_number: string;
  title: string;
  /** The listing's cover photo, when the order came from a listing that has one. */
  image_url: string | null;
  /** The listing's category, so a stock photo can stand in for a missing cover. */
  category: string | null;
  tracking_status: TrackingStatus;
  stage: DeliveryStage;
  /** Where the package is now, in a few words. */
  stage_label: string;
  progress: number;
  from_label: string;
  to_label: string;
  seller_name: string;
  buyer_name: string;
  weight_lbs: number | null;
  packages: number;
  delivery_date: string | null;
  delivery_slot: string | null;
  delivered_at: string | null;
  stops: DeliveryStop[];
  legs: DeliveryLeg[];
  /** The leg a driver is carrying the package on, if any. */
  current_leg: number | null;
  /** The stop the package waits at (pickup, a hand-over or the buyer), if not on a leg. */
  current_stop: number | null;
  /** Pay-for-Freight orders have two routes: the payment to the seller, then the goods to the buyer. */
  route_purpose: RoutePurpose | null;
  /** Whether every driver on the route has said yes yet. */
  route_status: RouteStatus;
}

export interface DeliveryList {
  items: TrackedDelivery[];
  counts: Record<DeliveryStage, number>;
}

/** One order's routes for its own page. */
export interface OrderRouteMap {
  order_id: number;
  /** Where the goods start and end, so the page has a map before a route is chosen. */
  seller: DeliveryStop;
  buyer: DeliveryStop;
  /** The chosen routes, confirmed or not: the goods route first, then the payment route. */
  routes: TrackedDelivery[];
}

const SCHEDULED: TrackingStatus[] = ["CONFIRMED", "ROUTES_IN_PROGRESS", "ROUTES_READY"];
const ON_THE_WAY: TrackingStatus[] = ["PICKUP_AVAILABLE", "PICKED_UP", "IN_TRANSIT", "PAYMENT_DELIVERED"];
const sqlList = (items: string[]) => items.map((s) => `'${s}'`).join(", ");
/** Pit-Stop booking states in which the package has been left at the Pit-Stop. */
const USED_PITSTOP = ["dropped_off", "stored", "released"];

/** A database row, untyped as pg returns it. */
type Row = Record<string, any>;
interface Point {
  lat: number;
  lng: number;
}
interface HubPoint extends Point {
  name: string | null;
}
export interface ZoneHubs {
  departure: HubPoint | null;
  arrival: HubPoint | null;
}

const ORDER_FIELDS = `o.id, o.tracking_status, to_char(o.delivery_date, 'YYYY-MM-DD') AS delivery_date, o.delivery_slot,
            o.weight_lbs, o.received_at, o.goods_ready_at,
            o.sender_address, o.sender_lat, o.sender_lng, o.source_name,
            o.destination_address, o.destination_lat, o.destination_lng,
            CASE WHEN jsonb_typeof(o.packages) = 'array'
                 THEN (SELECT SUM(COALESCE((pkg->>'count')::int, 1)) FROM jsonb_array_elements(o.packages) AS pkg)
                 ELSE 1 END AS package_count,
            COALESCE(p.name, NULLIF(o.package_description, ''), 'Order #' || o.id) AS title,
            p.id AS cover_product_id, p.category AS product_category, (SELECT pi.id FROM product_images pi WHERE pi.product_id = p.id ORDER BY pi.position, pi.id LIMIT 1) AS cover_image_id,
            su.full_name AS seller_name, bu.full_name AS buyer_name,
            rs.selected_route_id AS route_id, rs.status AS route_status, rs.route_purpose`;

const ORDER_JOINS = `LEFT JOIN products p ON p.id = o.product_id
     JOIN users su ON su.id = o.sender_user_id
     JOIN users bu ON bu.id = o.receiver_user_id`;

/**
 * Orders this viewer follows on the road. Drivers see the orders they carry a
 * leg of, as on their own tracking page. Pit-Stop Providers see none: the route
 * shows the seller's and buyer's addresses, which they are not shown elsewhere.
 */
function visibility(ctx: OrderContext, params: unknown[]): string {
  if (ctx.role === "admin") return "TRUE";
  switch (ctx.role) {
    case "sender":
      params.push(ctx.userId);
      return `o.sender_user_id = $${params.length}`;
    case "receiver":
      params.push(ctx.userId);
      return `o.receiver_user_id = $${params.length}`;
    case "driver":
      params.push(ctx.userId);
      return `EXISTS (
        SELECT 1 FROM route_segment_costs x
        JOIN segment_confirmations xc ON xc.segment_id = x.id AND xc.status = 'accepted'
        WHERE x.route_id = rs.selected_route_id AND x.transporter_id = $${params.length}
      )`;
    default:
      return "FALSE";
  }
}

function num(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function dayText(value: string | null): string {
  if (!value) return "";
  const d = new Date(`${value.slice(0, 10)}T12:00:00`);
  return d.toLocaleDateString("en-CA", { weekday: "short", month: "short", day: "numeric" });
}

function cellPoint(cell: unknown): Point | null {
  if (typeof cell !== "string" || !isValidCell(cell)) return null;
  const [lat, lng] = cellToLatLng(cell);
  return { lat, lng };
}

function hubPoint(name: unknown, lat: unknown, lng: unknown): HubPoint | null {
  const la = num(lat);
  const ln = num(lng);
  if (la == null || ln == null) return null;
  return { name: typeof name === "string" && name.trim() ? name.trim() : null, lat: la, lng: ln };
}

/**
 * Ids in route order; anything unreadable keeps its place as null. Zone links
 * may be negative: those are one-order links an accepted extension request added.
 */
function idsInOrder(value: unknown): (number | null)[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => {
    const n = Number(v);
    return Number.isInteger(n) && n !== 0 ? n : null;
  });
}

function sellerPlace(o: Row): Omit<DeliveryStop, "kind"> {
  return { label: String(o.sender_address || o.source_name || "Seller"), lat: num(o.sender_lat), lng: num(o.sender_lng), hub: null };
}

function buyerPlace(o: Row): Omit<DeliveryStop, "kind"> {
  return { label: String(o.destination_address || "Buyer"), lat: num(o.destination_lat), lng: num(o.destination_lng), hub: null };
}

/**
 * Where the hand-over after leg `i` happens. A sea or air leg starts at its
 * departure port or airport and ends at its arrival one; between two road legs
 * the drivers meet at the zone link's transfer point.
 */
export function handoverStop(
  i: number,
  modes: TransportMode[],
  zoneIds: (number | null)[],
  hubs: ReadonlyMap<number, ZoneHubs>,
  linkPoint: Point | null
): DeliveryStop {
  const next = modes[i + 1];
  const nextZone = zoneIds[i + 1];
  if (next && next !== "land" && nextZone != null) {
    const port = hubs.get(nextZone)?.departure;
    if (port) return { kind: "handover", label: port.name ?? `Hand-over ${i + 1}`, lat: port.lat, lng: port.lng, hub: next };
  }
  const prev = modes[i];
  const prevZone = zoneIds[i];
  if (prev && prev !== "land" && prevZone != null) {
    const port = hubs.get(prevZone)?.arrival;
    if (port) return { kind: "handover", label: port.name ?? `Hand-over ${i + 1}`, lat: port.lat, lng: port.lng, hub: prev };
  }
  return { kind: "handover", label: `Hand-over ${i + 1}`, lat: linkPoint?.lat ?? null, lng: linkPoint?.lng ?? null, hub: null };
}

/** Each row is one order on one chosen route; turns it into stops, legs and progress. */
async function buildDeliveries(rows: Row[]): Promise<TrackedDelivery[]> {
  if (rows.length === 0) return [];
  const routeIds = [...new Set(rows.map((r) => Number(r.route_id)))];
  const orderIds = [...new Set(rows.map((r) => Number(r.id)))];
  const [legs, bookings, routeRows] = await Promise.all([
    pool.query(
      `SELECT sc.route_id, sc.segment_index, sc.transporter_id, sc.transport_method, u.full_name,
              c.status AS confirm_status, c.leg_status
       FROM route_segment_costs sc
       LEFT JOIN segment_confirmations c ON c.segment_id = sc.id
       LEFT JOIN users u ON u.id = sc.transporter_id
       WHERE sc.route_id = ANY($1::int[])
       ORDER BY sc.route_id, sc.segment_index`,
      [routeIds]
    ),
    pool.query(
      `SELECT b.order_id, b.route_id, b.handover_index, b.status, s.name, s.lat, s.lng
       FROM pitstop_bookings b JOIN pitstop_storages s ON s.id = b.storage_id
       WHERE b.order_id = ANY($1::int[]) AND b.status NOT IN ('cancelled', 'not_needed')`,
      [orderIds]
    ),
    // A route keeps its zones and zone links in travel order: zone i carries leg i,
    // and link i is the hand-over after leg i.
    pool.query(`SELECT id, zone_ids, connection_ids FROM order_routes WHERE id = ANY($1::int[])`, [routeIds]),
  ]);
  const zonesByRoute = new Map<number, (number | null)[]>();
  const linksByRoute = new Map<number, (number | null)[]>();
  for (const r of routeRows.rows) {
    zonesByRoute.set(Number(r.id), idsInOrder(r.zone_ids));
    linksByRoute.set(Number(r.id), idsInOrder(r.connection_ids));
  }
  const allIds = (byRoute: Map<number, (number | null)[]>) => [
    ...new Set([...byRoute.values()].flat().filter((n): n is number => n != null)),
  ];
  const linkIds = allIds(linksByRoute);
  const connectionIds = linkIds.filter((id) => id > 0);
  const orderLinkIds = linkIds.filter((id) => id < 0).map((id) => -id);
  const zoneIds = allIds(zonesByRoute);
  const none = { rows: [] as Row[] };
  const [connections, orderLinks, zones, reaches] = await Promise.all([
    connectionIds.length
      ? pool.query(`SELECT id, recommended_transfer_cell, transfer_cells FROM zone_connections WHERE id = ANY($1::int[])`, [connectionIds])
      : none,
    // Where a driver who extended their zone meets the next one, and how far they drive for it.
    orderLinkIds.length
      ? pool.query(
          `SELECT l.id, l.transfer_cells, r.zone_id, r.gap_km, r.extra_fee
           FROM order_zone_links l JOIN segment_extension_requests r ON r.id = l.extension_request_id
           WHERE l.id = ANY($1::int[])`,
          [orderLinkIds]
        )
      : none,
    zoneIds.length
      ? pool.query(
          `SELECT id, departure_hub_name, departure_hub_lat, departure_hub_lng, arrival_hub_name, arrival_hub_lat, arrival_hub_lng
           FROM driver_zones WHERE id = ANY($1::int[])`,
          [zoneIds]
        )
      : none,
    // Drivers who agreed to go to the pickup or the drop-off from outside their zone.
    pool.query(
      `SELECT order_id, zone_id, side, gap_km, extra_fee FROM segment_extension_requests
       WHERE order_id = ANY($1::int[]) AND status = 'accepted' AND side IN ('pickup', 'dropoff')`,
      [orderIds]
    ),
  ]);
  const linkPoint = new Map<number, Point | null>();
  for (const c of connections.rows) {
    const cells = Array.isArray(c.transfer_cells) ? c.transfer_cells : [];
    linkPoint.set(Number(c.id), cellPoint(c.recommended_transfer_cell) ?? cellPoint(cells[0]));
  }
  const extensions = new Map<number, { zoneId: number; km: number | null; fee: number | null }>();
  for (const l of orderLinks.rows) {
    const cells = Array.isArray(l.transfer_cells) ? l.transfer_cells : [];
    linkPoint.set(-Number(l.id), cellPoint(cells[0]));
    extensions.set(-Number(l.id), { zoneId: Number(l.zone_id), km: num(l.gap_km), fee: num(l.extra_fee) });
  }
  const hubs = new Map<number, ZoneHubs>();
  for (const z of zones.rows) {
    hubs.set(Number(z.id), {
      departure: hubPoint(z.departure_hub_name, z.departure_hub_lat, z.departure_hub_lng),
      arrival: hubPoint(z.arrival_hub_name, z.arrival_hub_lat, z.arrival_hub_lng),
    });
  }

  return rows.map((o): TrackedDelivery => {
    const orderId = Number(o.id);
    const routeId = Number(o.route_id);
    const status = String(o.tracking_status) as TrackingStatus;
    const purpose: RoutePurpose | null = o.route_purpose === "payment" || o.route_purpose === "goods" ? o.route_purpose : null;
    const routeStatus: RouteStatus =
      o.route_status === "confirmed" || o.route_status === "partially_confirmed" ? o.route_status : "pending";
    const paymentRoute = purpose === "payment";
    const routeLegs = legs.rows.filter((l) => Number(l.route_id) === routeId);
    const modes: TransportMode[] = routeLegs.map((l) => (isTransportMode(l.transport_method) ? l.transport_method : "land"));
    const routeZones = zonesByRoute.get(routeId) ?? [];
    const links = linksByRoute.get(routeId) ?? [];
    const bookingAt = (i: number) =>
      bookings.rows.find(
        (b) =>
          Number(b.order_id) === orderId &&
          Number(b.handover_index) === i &&
          (b.route_id == null || Number(b.route_id) === routeId)
      );

    // The payment of a Pay-for-Freight order travels the other way, from the buyer to the seller.
    const seller = sellerPlace(o);
    const buyer = buyerPlace(o);
    const stops: DeliveryStop[] = [{ ...(paymentRoute ? buyer : seller), kind: "pickup" }];
    routeLegs.slice(0, -1).forEach((_leg, i) => {
      const booking = bookingAt(i);
      // The package goes through the Pit-Stop only once it is left there; until then the
      // drivers meet at the hand-over point and the Pit-Stop waits in case one is late.
      if (booking && USED_PITSTOP.includes(String(booking.status))) {
        stops.push({ kind: "pitstop", label: String(booking.name || "Pit-Stop"), lat: num(booking.lat), lng: num(booking.lng), hub: null });
        return;
      }
      const link = links[i];
      const stop = handoverStop(i, modes, routeZones, hubs, link != null ? linkPoint.get(link) ?? null : null);
      if (booking) stop.backup_pitstop = String(booking.name || "Pit-Stop");
      stops.push(stop);
    });
    stops.push({ ...(paymentRoute ? seller : buyer), kind: "dropoff" });
    // A hand-over with no point of its own sits halfway between its neighbours.
    stops.forEach((s, i) => {
      if (s.lat != null || i === 0 || i === stops.length - 1) return;
      const a = stops[i - 1];
      const b = stops[i + 1];
      if (a.lat != null && a.lng != null && b.lat != null && b.lng != null) {
        s.lat = (a.lat + b.lat) / 2;
        s.lng = (a.lng + b.lng) / 2;
      }
    });

    const legStatus = routeLegs.map((l) => String(l.leg_status ?? "not_started"));
    const started = legStatus.map((s) => s !== "not_started");
    // The payment has reached the seller once its last driver hands it over.
    const paymentArrived =
      status === "PAYMENT_DELIVERED" ||
      o.goods_ready_at != null ||
      (paymentRoute && phaseLegDelivered(legStatus as SegmentLegStatus[]));
    const delivered = status === "DELIVERED" || (paymentRoute && paymentArrived);
    const droppedAt = (i: number) => USED_PITSTOP.includes(String(bookingAt(i)?.status ?? ""));
    // The extension on either side of a leg belongs to it when its own zone made the offer,
    // and so does the trip to the seller or the buyer from outside that zone.
    const extensionOf = (i: number) => {
      const agreed: { km: number | null; fee: number | null }[] = [];
      for (const link of [links[i - 1], links[i]]) {
        const ext = link != null ? extensions.get(link) : undefined;
        if (ext && ext.zoneId === routeZones[i]) agreed.push(ext);
      }
      const ends = [i === 0 ? "pickup" : "", i === routeLegs.length - 1 ? "dropoff" : ""];
      for (const r of reaches.rows) {
        if (paymentRoute || Number(r.order_id) !== orderId || Number(r.zone_id) !== routeZones[i]) continue;
        if (ends.includes(String(r.side))) agreed.push({ km: num(r.gap_km), fee: num(r.extra_fee) });
      }
      if (agreed.length === 0) return null;
      const sum = (values: (number | null)[]) =>
        values.every((v) => v == null) ? null : Math.round(values.reduce<number>((t, v) => t + (v ?? 0), 0) * 100) / 100;
      return { km: sum(agreed.map((a) => a.km)), fee: sum(agreed.map((a) => a.fee)) };
    };
    const legStates: DeliveryLeg[] = routeLegs.map((l, i) => {
      const done = delivered || started.slice(i + 1).some(Boolean) || droppedAt(i);
      return {
        index: i,
        driver_id: Number(l.transporter_id ?? 0),
        driver_name: String(l.full_name ?? ""),
        state: done ? "done" : started[i] ? "carrying" : "waiting",
        mode: modes[i],
        extension: extensionOf(i),
      };
    });
    const n = Math.max(legStates.length, 1);
    const doneCount = legStates.filter((l) => l.state === "done").length;
    const carrying = legStates.find((l) => l.state === "carrying") ?? null;
    const waitingAt = !carrying && !delivered && doneCount > 0 && doneCount < legStates.length ? doneCount : null;
    const notMoving = doneCount === 0 && !carrying;

    let stage: DeliveryStage = "scheduled";
    let progress = 10;
    let label = `Drivers confirmed · ${dayText(o.delivery_date ? String(o.delivery_date) : null) || "soon"}`;
    if (delivered) {
      stage = "delivered";
      progress = 100;
      label = paymentRoute
        ? "Payment delivered to the seller"
        : o.received_at
          ? `Delivered ${dayText(new Date(o.received_at).toISOString())}`
          : "Delivered";
    } else if (routeStatus !== "confirmed") {
      progress = 5;
      const unanswered = routeLegs.filter((l) => String(l.confirm_status ?? "") !== "accepted").length;
      label =
        unanswered > 0
          ? `Waiting for ${unanswered} driver${unanswered === 1 ? "" : "s"} to confirm`
          : "Waiting for the drivers to confirm";
    } else if (purpose === "goods" && notMoving && !paymentArrived) {
      label = "Starts once the payment reaches the seller";
    } else if (purpose === "goods" && notMoving && o.goods_ready_at == null) {
      label = "Payment delivered · waiting for the seller to send the goods";
    } else if (ON_THE_WAY.includes(status) || doneCount > 0 || carrying) {
      stage = "on_the_way";
      progress = Math.min(95, Math.round(15 + (80 * (doneCount + (carrying ? 0.5 : 0))) / n));
      if (carrying) {
        label = `${carrying.driver_name} has it · leg ${carrying.index + 1} of ${legStates.length}`;
      } else if (waitingAt != null) {
        const stop = stops[waitingAt];
        const next = legStates[waitingAt];
        label =
          stop?.kind === "pitstop" || stop?.hub
            ? `At ${stop.label}, waiting for ${next?.driver_name ?? "the next driver"}`
            : `At hand-over ${waitingAt}, waiting for ${next?.driver_name ?? "the next driver"}`;
      } else {
        progress = 15;
        label = `Ready for pick-up by ${legStates[0]?.driver_name ?? "the driver"}`;
      }
    }

    return {
      order_id: orderId,
      package_number: packageNumber(orderId),
      title: String(o.title),
      image_url: o.cover_image_id != null ? productImageUrl(Number(o.cover_product_id), Number(o.cover_image_id)) : null,
      category: o.product_category != null ? String(o.product_category) : null,
      tracking_status: status,
      stage,
      stage_label: label,
      progress,
      from_label: stops[0].label,
      to_label: stops[stops.length - 1].label,
      seller_name: String(o.seller_name ?? ""),
      buyer_name: String(o.buyer_name ?? ""),
      weight_lbs: num(o.weight_lbs),
      packages: Number(o.package_count ?? 1),
      delivery_date: o.delivery_date ? String(o.delivery_date) : null,
      delivery_slot: o.delivery_slot == null ? null : String(o.delivery_slot),
      delivered_at: o.received_at && !paymentRoute ? new Date(String(o.received_at)).toISOString() : null,
      stops,
      legs: legStates,
      current_leg: carrying ? carrying.index : null,
      current_stop: delivered ? stops.length - 1 : waitingAt != null ? waitingAt : notMoving ? 0 : null,
      route_purpose: purpose,
      route_status: routeStatus,
    };
  });
}

export async function listTrackedDeliveries(
  ctx: OrderContext,
  filter: { q?: string } = {}
): Promise<DeliveryList> {
  const params: unknown[] = [];
  const where = [visibility(ctx, params), "o.deleted_at IS NULL", "o.shipping_method <> 'pickup'"];
  where.push(
    `(o.tracking_status IN (${sqlList([...SCHEDULED, ...ON_THE_WAY])})
      OR (o.tracking_status = 'DELIVERED' AND COALESCE(o.received_at, o.updated_at) > NOW() - INTERVAL '30 days'))`
  );
  const q = filter.q?.trim();
  if (q) {
    const id = Number((q.match(/(\d{1,9})/) ?? [])[1]);
    params.push(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    const like = `$${params.length}`;
    const idMatch = Number.isInteger(id) && id > 0 ? ` OR o.id = ${id}` : "";
    where.push(`(p.name ILIKE ${like} OR su.full_name ILIKE ${like} OR bu.full_name ILIKE ${like}
                 OR o.destination_address ILIKE ${like}${idMatch})`);
  }

  // One route per order: the goods route of a Pay-for-Freight order, not its payment route.
  const orders = await pool.query(
    `SELECT DISTINCT ON (o.id) ${ORDER_FIELDS}
     FROM orders o
     JOIN route_selections rs ON rs.order_id = o.id AND rs.status = 'confirmed'
     ${ORDER_JOINS}
     WHERE ${where.join(" AND ")}
     ORDER BY o.id, (COALESCE(rs.route_purpose, '') = 'payment'), rs.id DESC`,
    params
  );
  const items = await buildDeliveries(orders.rows);

  const rank: Record<DeliveryStage, number> = { on_the_way: 0, scheduled: 1, delivered: 2 };
  items.sort((a, b) => {
    if (rank[a.stage] !== rank[b.stage]) return rank[a.stage] - rank[b.stage];
    if (a.stage === "delivered") return (b.delivered_at ?? "").localeCompare(a.delivered_at ?? "");
    return (a.delivery_date ?? "").localeCompare(b.delivery_date ?? "") || a.order_id - b.order_id;
  });
  const counts: Record<DeliveryStage, number> = { scheduled: 0, on_the_way: 0, delivered: 0 };
  items.forEach((d) => counts[d.stage]++);
  return { items: items.slice(0, 150), counts };
}

/**
 * One order's routes for its own page, in any status: the chosen route even
 * before its drivers confirm, and long after it was delivered. Null when the
 * viewer may not see the order.
 */
export async function getOrderRouteMap(ctx: OrderContext, orderId: number): Promise<OrderRouteMap | null> {
  const params: unknown[] = [orderId];
  const where = ["o.id = $1", visibility(ctx, params)];
  if (ctx.role !== "admin") where.push("o.deleted_at IS NULL");
  const result = await pool.query(
    `SELECT ${ORDER_FIELDS}
     FROM orders o
     LEFT JOIN route_selections rs ON rs.order_id = o.id AND rs.status <> 'rejected'
     ${ORDER_JOINS}
     WHERE ${where.join(" AND ")}
     ORDER BY (COALESCE(rs.route_purpose, '') = 'payment'), rs.id DESC`,
    params
  );
  const first = result.rows[0];
  if (!first) return null;
  // The newest choice for each purpose (goods, payment or a single route).
  const seen = new Set<string>();
  const chosen = result.rows.filter((r) => {
    if (r.route_id == null) return false;
    const purpose = String(r.route_purpose ?? "standard");
    if (seen.has(purpose)) return false;
    seen.add(purpose);
    return true;
  });
  return {
    order_id: Number(first.id),
    seller: { ...sellerPlace(first), kind: "pickup" },
    buyer: { ...buyerPlace(first), kind: "dropoff" },
    routes: await buildDeliveries(chosen),
  };
}
