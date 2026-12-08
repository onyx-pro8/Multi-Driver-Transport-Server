import { cellToLatLng, isValidCell } from "h3-js";
import { pool } from "../database";
import type { TrackingStatus } from "../models/orderTracking.model";
import { isTransportMode, type TransportMode } from "../models/transportMode.model";
import type { OrderContext } from "./order.service";
import { packageNumber } from "./pitstopBooking.service";
import { productImageUrl } from "./product.service";

/**
 * Track deliveries (Draft WP2): every order on a confirmed multi-driver route
 * that the viewer may follow, with its stops on the map, each leg and who
 * carries it, where the package is now and how far along it is.
 */

export type DeliveryStage = "scheduled" | "on_the_way" | "delivered";
export type LegState = "waiting" | "carrying" | "done";
export type StopKind = "pickup" | "handover" | "pitstop" | "dropoff";

export interface DeliveryStop {
  kind: StopKind;
  label: string;
  lat: number | null;
  lng: number | null;
}

export interface DeliveryLeg {
  index: number;
  driver_id: number;
  driver_name: string;
  state: LegState;
  /** How this leg travels, so the map can follow roads, sea lanes or a flight path. */
  mode: TransportMode;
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
}

export interface DeliveryList {
  items: TrackedDelivery[];
  counts: Record<DeliveryStage, number>;
}

const SCHEDULED: TrackingStatus[] = ["CONFIRMED", "ROUTES_IN_PROGRESS", "ROUTES_READY"];
const ON_THE_WAY: TrackingStatus[] = ["PICKUP_AVAILABLE", "PICKED_UP", "IN_TRANSIT", "PAYMENT_DELIVERED"];
const sqlList = (items: string[]) => items.map((s) => `'${s}'`).join(", ");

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

function cellPoint(cell: unknown): { lat: number; lng: number } | null {
  if (typeof cell !== "string" || !isValidCell(cell)) return null;
  const [lat, lng] = cellToLatLng(cell);
  return { lat, lng };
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

  const orders = await pool.query(
    `SELECT DISTINCT ON (o.id)
            o.id, o.tracking_status, to_char(o.delivery_date, 'YYYY-MM-DD') AS delivery_date, o.delivery_slot,
            o.weight_lbs, o.received_at, o.updated_at,
            o.sender_address, o.sender_lat, o.sender_lng, o.source_name,
            o.destination_address, o.destination_lat, o.destination_lng,
            CASE WHEN jsonb_typeof(o.packages) = 'array' THEN jsonb_array_length(o.packages) ELSE 1 END AS package_count,
            COALESCE(p.name, NULLIF(o.package_description, ''), 'Order #' || o.id) AS title,
            p.id AS cover_product_id, p.category AS product_category, (SELECT pi.id FROM product_images pi WHERE pi.product_id = p.id ORDER BY pi.position, pi.id LIMIT 1) AS cover_image_id,
            su.full_name AS seller_name, bu.full_name AS buyer_name,
            rs.selected_route_id AS route_id
     FROM orders o
     JOIN route_selections rs ON rs.order_id = o.id AND rs.status = 'confirmed'
     LEFT JOIN products p ON p.id = o.product_id
     JOIN users su ON su.id = o.sender_user_id
     JOIN users bu ON bu.id = o.receiver_user_id
     WHERE ${where.join(" AND ")}
     ORDER BY o.id, (COALESCE(rs.route_purpose, '') = 'payment'), rs.id DESC`,
    params
  );
  if (orders.rows.length === 0) return { items: [], counts: { scheduled: 0, on_the_way: 0, delivered: 0 } };

  const routeIds = orders.rows.map((r) => Number(r.route_id));
  const orderIds = orders.rows.map((r) => Number(r.id));
  const [legs, bookings] = await Promise.all([
    pool.query(
      `SELECT sc.route_id, sc.segment_index, sc.transporter_id, sc.to_node_id, sc.transport_method, u.full_name, c.leg_status
       FROM route_segment_costs sc
       LEFT JOIN segment_confirmations c ON c.segment_id = sc.id
       JOIN users u ON u.id = sc.transporter_id
       WHERE sc.route_id = ANY($1::int[])
       ORDER BY sc.route_id, sc.segment_index`,
      [routeIds]
    ),
    pool.query(
      `SELECT b.order_id, b.handover_index, b.status, s.name, s.lat, s.lng
       FROM pitstop_bookings b JOIN pitstop_storages s ON s.id = b.storage_id
       WHERE b.order_id = ANY($1::int[]) AND b.status NOT IN ('cancelled', 'not_needed')`,
      [orderIds]
    ),
  ]);
  // A route keeps its zone links in travel order: link i is the hand-over after leg i.
  // (A leg's to_node_id is a zone id, not a link id.)
  const routeLinks = await pool.query(`SELECT id, connection_ids FROM order_routes WHERE id = ANY($1::int[])`, [routeIds]);
  const linksByRoute = new Map<number, number[]>();
  for (const r of routeLinks.rows) {
    const ids = Array.isArray(r.connection_ids) ? r.connection_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0) : [];
    linksByRoute.set(Number(r.id), ids);
  }
  const connectionIds = [...new Set([...linksByRoute.values()].flat())];
  const connections = connectionIds.length
    ? await pool.query(`SELECT id, recommended_transfer_cell, transfer_cells FROM zone_connections WHERE id = ANY($1::int[])`, [
        connectionIds,
      ])
    : { rows: [] as Record<string, unknown>[] };
  const handoverPoint = new Map<number, { lat: number; lng: number } | null>();
  for (const c of connections.rows) {
    const cells = Array.isArray(c.transfer_cells) ? c.transfer_cells : [];
    handoverPoint.set(Number(c.id), cellPoint(c.recommended_transfer_cell) ?? cellPoint(cells[0]));
  }

  const items = orders.rows.map((o): TrackedDelivery => {
    const orderId = Number(o.id);
    const status = String(o.tracking_status) as TrackingStatus;
    const routeLegs = legs.rows.filter((l) => Number(l.route_id) === Number(o.route_id));
    const stops: DeliveryStop[] = [
      {
        kind: "pickup",
        label: String(o.sender_address || o.source_name || "Seller"),
        lat: num(o.sender_lat),
        lng: num(o.sender_lng),
      },
    ];
    routeLegs.slice(0, -1).forEach((_leg, i) => {
      const booking = bookings.rows.find((b) => Number(b.order_id) === orderId && Number(b.handover_index) === i);
      if (booking) {
        stops.push({ kind: "pitstop", label: String(booking.name || "Pit-Stop"), lat: num(booking.lat), lng: num(booking.lng) });
        return;
      }
      const link = linksByRoute.get(Number(o.route_id))?.[i];
      const point = link != null ? handoverPoint.get(link) ?? null : null;
      stops.push({ kind: "handover", label: `Hand-over ${i + 1}`, lat: point?.lat ?? null, lng: point?.lng ?? null });
    });
    stops.push({
      kind: "dropoff",
      label: String(o.destination_address || "Buyer"),
      lat: num(o.destination_lat),
      lng: num(o.destination_lng),
    });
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

    const delivered = status === "DELIVERED";
    const started = routeLegs.map((l) => l.leg_status != null && String(l.leg_status) !== "not_started");
    const droppedAt = (i: number) =>
      bookings.rows.some(
        (b) =>
          Number(b.order_id) === orderId &&
          Number(b.handover_index) === i &&
          ["dropped_off", "stored", "released"].includes(String(b.status))
      );
    const legStates: DeliveryLeg[] = routeLegs.map((l, i) => {
      const done = delivered || started.slice(i + 1).some(Boolean) || droppedAt(i);
      return {
        index: i,
        driver_id: Number(l.transporter_id),
        driver_name: String(l.full_name ?? ""),
        state: done ? "done" : started[i] ? "carrying" : "waiting",
        mode: isTransportMode(l.transport_method) ? l.transport_method : "land",
      };
    });
    const n = Math.max(legStates.length, 1);
    const doneCount = legStates.filter((l) => l.state === "done").length;
    const carrying = legStates.find((l) => l.state === "carrying") ?? null;
    const waitingAt = !carrying && !delivered && doneCount > 0 && doneCount < legStates.length ? doneCount : null;

    let stage: DeliveryStage = "scheduled";
    let progress = 10;
    let label = `Drivers confirmed · ${dayText(o.delivery_date ? String(o.delivery_date) : null) || "soon"}`;
    if (delivered) {
      stage = "delivered";
      progress = 100;
      label = o.received_at ? `Delivered ${dayText(new Date(o.received_at).toISOString())}` : "Delivered";
    } else if (ON_THE_WAY.includes(status) || doneCount > 0 || carrying) {
      stage = "on_the_way";
      progress = Math.min(95, Math.round(15 + (80 * (doneCount + (carrying ? 0.5 : 0))) / n));
      if (carrying) {
        label = `${carrying.driver_name} has it · leg ${carrying.index + 1} of ${legStates.length}`;
      } else if (waitingAt != null) {
        const stop = stops[waitingAt];
        const next = legStates[waitingAt];
        label =
          stop?.kind === "pitstop"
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
      delivered_at: o.received_at ? new Date(String(o.received_at)).toISOString() : null,
      stops,
      legs: legStates,
      current_leg: carrying ? carrying.index : null,
      current_stop: delivered ? stops.length - 1 : waitingAt != null ? waitingAt : !carrying && doneCount === 0 ? 0 : null,
    };
  });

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
