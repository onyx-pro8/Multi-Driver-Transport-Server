import { gridDisk, latLngToCell } from "h3-js";
import { pool } from "../database";
import type { DeliveryOption, PaymentType } from "../models/mdtms.model";
import type { OrderResponse } from "../models/order.model";
import { acceptOrder, createOrderFromProduct } from "../services/productOrder.service";
import { addProductImage, createProduct, setProductStatus } from "../services/product.service";
import { confirmSegment, selectRoute } from "../services/route_confirmation.service";
import { requestRoutes } from "../services/sellerOrder.service";
import { recalculateAllZoneConnections } from "../services/zoneConnection.service";
import { addPerson } from "./people";

/** A small market in Toronto for tests: a seller, a buyer, two drivers who meet half way, and a Pit-Stop there. */

const PICKUP = { lat: 43.6532, lng: -79.3832 };
const HALF_WAY = { lat: 43.6766, lng: -79.3916 };
const DOOR = { lat: 43.7, lng: -79.4 };
const PHOTO = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export interface Market {
  seller: number;
  buyer: number;
  /** The first driver collects from the seller, the second delivers to the buyer. */
  drivers: [number, number];
  pitstop: number;
  admin: number;
  zones: [number, number];
  storage: number;
}

export async function addZone(driver: number, name: string, at: { lat: number; lng: number }, fee: number, currency: string, storage: number): Promise<number> {
  const result = await pool.query(
    `INSERT INTO driver_zones
       (owner_user_id, driver_name, zone_name, resolution, h3_cells, transport_modes, transport_mode, rate_cost, currency,
        base_fee, cost_per_km, minimum_fee, schedule_pattern, operation_start_date, operation_end_date, operating_start_time, operating_end_time,
        pricing_mode, pitstop_storage_id, pitstop_auto, max_length_in, max_width_in, max_depth_in, max_weight_lbs)
     VALUES ($1, $2, $2, 8, $3::jsonb, ARRAY['land'], 'land', 0, $4, 1, 0, $5, 'daily', '2020-01-01', '2099-12-31', '00:00', '23:59',
             'system', $6, FALSE, 100, 100, 100, 500) RETURNING id`,
    [driver, name, JSON.stringify(gridDisk(latLngToCell(at.lat, at.lng, 8), 4)), currency, fee, storage]
  );
  return Number(result.rows[0].id);
}

export async function openMarket(options: { currency?: string; fees?: [number, number]; joined?: Date } = {}): Promise<Market> {
  const currency = options.currency ?? "CAD";
  const joined = { joined: options.joined };
  const [seller, buyer, first, second, pitstop, admin] = [
    await addPerson(["sender"], { name: "Sally Seller", ...joined }),
    await addPerson(["receiver"], { name: "Ben Buyer" }),
    await addPerson(["driver"], { name: "Dan Driver", ...joined }),
    await addPerson(["driver"], { name: "Eve Driver", ...joined }),
    await addPerson(["pitstop"], { name: "Pia Pitstop", ...joined }),
    await addPerson(["admin"], { name: "Ada Admin" }),
  ];
  const storage = await pool.query(
    `INSERT INTO pitstop_storages (owner_user_id, name, company_name, address, lat, lng, length_in, width_in, depth_in, max_weight_lbs,
                                   quantity, system_rate_per_hour, status)
     VALUES ($1, 'Half Way Box', 'Pia Storage', '5 Middle Street', $2, $3, 50, 50, 50, 200, 5, 1.5, 'approved') RETURNING id`,
    [pitstop, HALF_WAY.lat, HALF_WAY.lng]
  );
  const storageId = Number(storage.rows[0].id);
  // Only this market's zones take part, so tests in one file do not mix.
  await pool.query(`UPDATE driver_zones SET available = FALSE`);
  // The least each driver charges for a trip, which is more than these short trips cost.
  const fees = options.fees ?? [18, 14];
  const zones: [number, number] = [
    await addZone(first, "South", PICKUP, fees[0], currency, storageId),
    await addZone(second, "North", DOOR, fees[1], currency, storageId),
  ];
  await recalculateAllZoneConnections();
  return { seller, buyer, drivers: [first, second], pitstop, admin, zones, storage: storageId };
}

export async function addListing(
  m: Market,
  options: { price?: number; currency?: string; delivery?: DeliveryOption[]; payments?: PaymentType[]; publish?: boolean } = {}
): Promise<number> {
  const viewer = { userId: m.seller, isAdmin: false };
  const product = await createProduct(m.seller, {
    name: "Apples", description: "Crisp and red", category: "fruits", unit: "box", price: options.price ?? 40,
    currency: options.currency ?? "CAD", stock_qty: 50, min_qty: 1, harvest_date: "2026-01-01",
    pickup_address: "1 Market Street", pickup_lat: PICKUP.lat, pickup_lng: PICKUP.lng,
    delivery_options: options.delivery ?? ["mdtms", "pickup"], payment_methods: options.payments ?? ["cash", "cod", "online"],
    unit_weight_lbs: 5, box_length_in: 10, box_width_in: 8, box_height_in: 6, box_capacity: 1,
  });
  await addProductImage(product.id, viewer, PHOTO);
  if (options.publish !== false) await setProductStatus(product.id, viewer, "publish");
  return product.id;
}

const tomorrow = () => {
  const d = new Date(Date.now() + 86400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export async function placeOrder(
  m: Market,
  productId: number,
  options: { quantity?: number; pay?: PaymentType; how?: DeliveryOption } = {}
): Promise<OrderResponse> {
  return createOrderFromProduct(m.buyer, {
    product_id: productId, quantity: options.quantity ?? 2, payment_type: options.pay ?? "online", shipment_method: options.how ?? "mdtms",
    delivery_date: tomorrow(), delivery_slot: "anytime", destination_address: "9 Buyer Road", destination_lat: DOOR.lat, destination_lng: DOOR.lng,
  });
}

export const sellerOf = (m: Market) => ({ userId: m.seller, role: "sender" as const });
export const buyerOf = (m: Market) => ({ userId: m.buyer, role: "receiver" as const });
export const driverCtx = (id: number) => ({ userId: id, role: "driver" as const });

/** The route with both drivers, found the way the seller finds it. */
export async function findRoute(m: Market, orderId: number): Promise<{ route_id: number; segments: { segment_id: number; transporter_id: number }[] }> {
  const { comparison } = await requestRoutes(orderId, sellerOf(m));
  const route = comparison.routes.find((r) => new Set(r.segments.map((s) => s.transporter_id)).size === 2) ?? comparison.routes[0];
  if (!route) throw new Error("no route found");
  return { route_id: route.route_id, segments: route.segments.map((s) => ({ segment_id: s.segment_id, transporter_id: s.transporter_id })) };
}

/** Accepted by the seller, route chosen, every driver confirmed. Returns the segments in order. */
export async function arrangeDelivery(m: Market, orderId: number): Promise<{ route_id: number; segments: number[] }> {
  await acceptOrder(orderId, sellerOf(m));
  const route = await findRoute(m, orderId);
  await selectRoute(orderId, route.route_id, m.seller, sellerOf(m));
  for (const s of route.segments) await confirmSegment(s.segment_id, s.transporter_id, driverCtx(s.transporter_id));
  return { route_id: route.route_id, segments: route.segments.map((s) => s.segment_id) };
}
