import { createHash, randomInt } from "node:crypto";
import { pool } from "../database";
import { storageRatePerHour, type Temperature } from "../models/mdtms.model";
import { getMdtmsSettings } from "./mdtmsSettings.service";
import { createUserNotification, listAdminUserIds, notifyOrderAudience, notifyUsers } from "./notification.service";
import type { OrderContext } from "./order.service";
import { planRoute, sendPitstopTransferMessage } from "./driverInbox.service";
import { holdForPitstop } from "./orderHold.service";
import { isPayoutBlocked } from "./payoutAccount.service";
import { productImageUrl } from "./product.service";
import { noteProgress } from "./shares.service";

/**
 * Pit-Stop handover (Draft: Pit-stop Storage & Transfer-points; design spec
 * 8.2 Package transfer workflow).
 *
 *  - A booking is made for every hand-over at a Pit-Stop once the route is
 *    confirmed. It is only used if the next driver is late.
 *  - Drop-off: the outgoing driver leaves the package and notes its condition.
 *  - Check-in: the provider confirms with the package number. A one-time
 *    release code goes to the next driver only.
 *  - Release: the next driver gives the code; the provider releases the
 *    package and the storage fee (hours × rate) is added to the order.
 *  - Every step is written to an append-only custody log.
 */

export class BookingError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export type BookingStatus = "reserved" | "dropped_off" | "stored" | "released" | "not_needed" | "cancelled";
/** Provider dashboard colours: green = stored, yellow = waiting, red = problem. */
export type BookingTone = "incoming" | "action" | "stored" | "waiting" | "problem" | "done";
export type ProblemKind = "capacity" | "temperature" | "damaged" | "late" | "other";

const MAX_CODE_ATTEMPTS = 5;
/** A stored package turns yellow when the next driver has not come within this time. */
const COLLECTION_GRACE_MINUTES = 60;
const ACTIVE: BookingStatus[] = ["dropped_off", "stored"];

const PROBLEM_LABELS: Record<ProblemKind, string> = {
  capacity: "No space left",
  temperature: "Temperature problem",
  damaged: "Damaged package",
  late: "Driver did not come",
  other: "Other problem",
};

export interface CustodyEvent {
  id: number;
  event: string;
  actor_name: string | null;
  note: string | null;
  created_at: string;
}

export interface PitstopBooking {
  id: number;
  order_id: number;
  route_id: number;
  handover_index: number;
  package_number: string;
  status: BookingStatus;
  tone: BookingTone;
  label: string;
  storage: {
    id: number;
    name: string;
    company_name: string;
    address: string;
    temperature: Temperature;
    owner_user_id: number;
  };
  from_driver: { id: number; name: string };
  to_driver: { id: number; name: string };
  order: {
    product_name: string | null;
    temperature: string | null;
    quantity: number | null;
    unit: string | null;
    /** The listing's cover photo and category, for a thumbnail. */
    image_url: string | null;
    category: string | null;
  };
  expected_at: string | null;
  dropped_at: string | null;
  drop_condition: string | null;
  drop_note: string | null;
  stored_at: string | null;
  compartment: string | null;
  check_in_condition: string | null;
  released_at: string | null;
  rate_per_hour: number | null;
  hours_billed: number | null;
  fee: number | null;
  /** While stored: what the fee would be if released now. */
  fee_so_far: number | null;
  problem: string | null;
  problem_note: string | null;
  code_locked: boolean;
  events?: CustodyEvent[];
}

export interface ProviderBookingSummary {
  incoming: number;
  to_check_in: number;
  stored: number;
  waiting: number;
  problems: number;
  released: number;
  earned: number;
}

export function packageNumber(orderId: number): string {
  return `PKG-${String(orderId).padStart(5, "0")}`;
}

function normalisePackageNumber(text: string): string {
  return text.trim().toUpperCase().replace(/\s+/g, "");
}

function hashCode(bookingId: number, code: string): string {
  return createHash("sha256").update(`${bookingId}:${code.trim()}`).digest("hex");
}

function newCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** Billed per started hour, at least one hour. */
export function storageFee(storedAt: Date, releasedAt: Date, ratePerHour: number | null): { hours: number; fee: number } {
  const hours = Math.max(1, Math.ceil((releasedAt.getTime() - storedAt.getTime()) / 3_600_000 - 1e-9));
  const fee = Math.round(hours * Number(ratePerHour ?? 0) * 100) / 100;
  return { hours, fee };
}

const iso = (v: unknown) => (v ? new Date(String(v)).toISOString() : null);
const num = (v: unknown) => (v == null ? null : Number(v));

const SELECT_BOOKING = `
  SELECT b.*, s.name AS storage_name, s.company_name AS storage_company, s.address AS storage_address,
         s.temperature AS storage_temperature, s.owner_user_id AS storage_owner,
         fd.full_name AS from_name, td.full_name AS to_name,
         p.name AS product_name, o.temperature AS order_temperature, o.product_qty, p.unit,
         p.id AS cover_product_id, p.category AS product_category, (SELECT pi.id FROM product_images pi WHERE pi.product_id = p.id ORDER BY pi.position, pi.id LIMIT 1) AS cover_image_id
  FROM pitstop_bookings b
  JOIN pitstop_storages s ON s.id = b.storage_id
  JOIN users fd ON fd.id = b.from_driver_id
  JOIN users td ON td.id = b.to_driver_id
  JOIN orders o ON o.id = b.order_id
  LEFT JOIN products p ON p.id = o.product_id`;

function toBooking(r: Record<string, unknown>, now = new Date()): PitstopBooking {
  const status = String(r.status) as BookingStatus;
  const storedAt = r.stored_at ? new Date(String(r.stored_at)) : null;
  const rate = num(r.rate_per_hour);
  const toName = String(r.to_name ?? "");
  let tone: BookingTone;
  let label: string;
  if (r.problem && (status === "dropped_off" || status === "stored" || status === "reserved")) {
    tone = "problem";
    label = String(r.problem);
  } else if (status === "reserved") {
    tone = "incoming";
    label = "Booked";
  } else if (status === "dropped_off") {
    tone = "action";
    label = "Confirm check-in";
  } else if (status === "stored") {
    const late = storedAt != null && now.getTime() - storedAt.getTime() > COLLECTION_GRACE_MINUTES * 60_000;
    tone = late ? "waiting" : "stored";
    label = late ? `Waiting for ${toName}` : "Stored";
  } else {
    tone = "done";
    label = status === "released" ? "Released" : status === "not_needed" ? "Not needed" : "Cancelled";
  }
  return {
    id: Number(r.id),
    order_id: Number(r.order_id),
    route_id: Number(r.route_id),
    handover_index: Number(r.handover_index),
    package_number: String(r.package_number),
    status,
    tone,
    label,
    storage: {
      id: Number(r.storage_id),
      name: String(r.storage_name ?? ""),
      company_name: String(r.storage_company ?? ""),
      address: String(r.storage_address ?? ""),
      temperature: String(r.storage_temperature ?? "normal") as Temperature,
      owner_user_id: Number(r.storage_owner),
    },
    from_driver: { id: Number(r.from_driver_id), name: String(r.from_name ?? "") },
    to_driver: { id: Number(r.to_driver_id), name: toName },
    order: {
      product_name: r.product_name == null ? null : String(r.product_name),
      temperature: r.order_temperature == null ? null : String(r.order_temperature),
      quantity: num(r.product_qty),
      unit: r.unit == null ? null : String(r.unit),
      image_url: r.cover_image_id != null ? productImageUrl(Number(r.cover_product_id), Number(r.cover_image_id)) : null,
      category: r.product_category == null ? null : String(r.product_category),
    },
    expected_at: iso(r.expected_at),
    dropped_at: iso(r.dropped_at),
    drop_condition: r.drop_condition == null ? null : String(r.drop_condition),
    drop_note: r.drop_note == null ? null : String(r.drop_note),
    stored_at: storedAt ? storedAt.toISOString() : null,
    compartment: r.compartment == null ? null : String(r.compartment),
    check_in_condition: r.check_in_condition == null ? null : String(r.check_in_condition),
    released_at: iso(r.released_at),
    rate_per_hour: rate,
    hours_billed: num(r.hours_billed),
    fee: num(r.fee),
    fee_so_far: status === "stored" && storedAt ? storageFee(storedAt, now, rate).fee : null,
    problem: r.problem == null ? null : String(r.problem),
    problem_note: r.problem_note == null ? null : String(r.problem_note),
    code_locked: status === "stored" && Number(r.code_attempts ?? 0) >= MAX_CODE_ATTEMPTS,
  };
}

async function loadBooking(id: number): Promise<PitstopBooking> {
  const result = await pool.query(`${SELECT_BOOKING} WHERE b.id = $1`, [id]);
  if (!result.rows[0]) throw new BookingError("Booking not found", 404);
  return toBooking(result.rows[0]);
}

async function loadEvents(bookingId: number): Promise<CustodyEvent[]> {
  const result = await pool.query(
    `SELECT e.*, u.full_name FROM pitstop_custody_events e LEFT JOIN users u ON u.id = e.actor_user_id
     WHERE e.booking_id = $1 ORDER BY e.created_at, e.id`,
    [bookingId]
  );
  return result.rows.map((r) => ({
    id: Number(r.id),
    event: String(r.event),
    actor_name: r.full_name == null ? null : String(r.full_name),
    note: r.note == null ? null : String(r.note),
    created_at: new Date(r.created_at).toISOString(),
  }));
}

async function logEvent(bookingId: number, event: string, actorId: number | null, note: string | null = null) {
  await pool.query(
    `INSERT INTO pitstop_custody_events (booking_id, event, actor_user_id, note) VALUES ($1, $2, $3, $4)`,
    [bookingId, event, actorId, note]
  );
}

function isProviderOrAdmin(b: PitstopBooking, ctx: OrderContext): boolean {
  return ctx.role === "admin" || b.storage.owner_user_id === ctx.userId;
}

// ---------------------------------------------------------------------------
// Booking when the route is confirmed
// ---------------------------------------------------------------------------

/** Book the Pit-Stop at each hand-over of a confirmed route. Returns how many were booked. */
export async function reservePitstopsForRoute(routeId: number): Promise<number> {
  const { order_id, legs } = await planRoute(routeId);
  let booked = 0;
  for (let i = 0; i < legs.length - 1; i++) {
    const giver = legs[i];
    const taker = legs[i + 1];
    if (!giver.pitstop || giver.driver_id === taker.driver_id) continue;
    const owner = await pool.query(`SELECT owner_user_id FROM pitstop_storages WHERE id = $1`, [giver.pitstop.id]);
    // Not registered for payouts yet: the drivers meet at the hand-over point instead.
    if (owner.rows[0] && (await isPayoutBlocked(Number(owner.rows[0].owner_user_id)))) continue;
    const handover = giver.segment_index;
    const inserted = await pool.query(
      `INSERT INTO pitstop_bookings
         (order_id, route_id, handover_index, storage_id, from_driver_id, to_driver_id, package_number, expected_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (route_id, handover_index) DO NOTHING
       RETURNING id`,
      [order_id, routeId, handover, giver.pitstop.id, giver.driver_id, taker.driver_id, packageNumber(order_id), giver.handover_at]
    );
    if (!inserted.rowCount) continue;
    const id = Number(inserted.rows[0].id);
    booked += 1;
    await logEvent(id, "reserved", null, `Hand-over ${handover + 1}: ${giver.driver_name} to ${taker.driver_name}`);
    if (owner.rows[0]) {
      await createUserNotification({
        user_id: Number(owner.rows[0].owner_user_id),
        order_id,
        type: "pitstop_status",
        title: `${giver.pitstop.name} booked for order #${order_id}`,
        body: `${packageNumber(order_id)} may be left with you around ${giver.handover_at.toLocaleString("en-US", {
          weekday: "short",
          hour: "numeric",
          minute: "2-digit",
        })} if ${taker.driver_name} is late.`,
        link: "/pitstop/packages",
      });
    }
  }
  return booked;
}

/** The next driver took the package straight from the previous one. */
export async function markBookingNotNeeded(routeId: number, handoverIndex: number): Promise<void> {
  const result = await pool.query(
    `UPDATE pitstop_bookings SET status = 'not_needed', updated_at = NOW()
     WHERE route_id = $1 AND handover_index = $2 AND status = 'reserved' RETURNING id`,
    [routeId, handoverIndex]
  );
  for (const row of result.rows) await logEvent(Number(row.id), "not_needed", null, "Handed over directly");
}

/**
 * Bookings not yet used are cancelled with the order. A package already at a
 * Pit-Stop stays there, marked red, until the System Admin says what to do.
 */
export async function cancelBookingsForOrder(orderId: number, actorId: number | null): Promise<void> {
  const result = await pool.query(
    `UPDATE pitstop_bookings SET status = 'cancelled', updated_at = NOW()
     WHERE order_id = $1 AND status = 'reserved' RETURNING id`,
    [orderId]
  );
  for (const row of result.rows) await logEvent(Number(row.id), "cancelled", actorId, "Order cancelled");
  const held = await pool.query(
    `UPDATE pitstop_bookings
     SET problem = 'Order cancelled', problem_note = 'Keep the package until the System Admin tells you what to do.',
         updated_at = NOW()
     WHERE order_id = $1 AND status IN ('dropped_off', 'stored') RETURNING id`,
    [orderId]
  );
  for (const row of held.rows) {
    await logEvent(Number(row.id), "problem", actorId, "Order cancelled while the package was here");
    await alertProblem(await loadBooking(Number(row.id)), "Order cancelled", "Keep the package until the System Admin tells you what to do.", actorId ?? 0);
  }
}

/** Why a driver cannot start their leg: the package is waiting at a Pit-Stop for a code. */
export async function heldAtPitstop(routeId: number, handoverIndex: number): Promise<string | null> {
  const result = await pool.query(
    `SELECT s.name FROM pitstop_bookings b JOIN pitstop_storages s ON s.id = b.storage_id
     WHERE b.route_id = $1 AND b.handover_index = $2 AND b.status IN ('dropped_off', 'stored')`,
    [routeId, handoverIndex]
  );
  return result.rows[0] ? String(result.rows[0].name) : null;
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

export async function listProviderBookings(
  ownerId: number,
  scope: "active" | "all" = "active"
): Promise<{ items: PitstopBooking[]; summary: ProviderBookingSummary }> {
  const result = await pool.query(
    `${SELECT_BOOKING}
     WHERE s.owner_user_id = $1
     ORDER BY CASE b.status WHEN 'dropped_off' THEN 0 WHEN 'stored' THEN 1 WHEN 'reserved' THEN 2 ELSE 3 END,
              COALESCE(b.expected_at, b.created_at) DESC`,
    [ownerId]
  );
  const now = new Date();
  const all = result.rows.map((r) => toBooking(r, now));
  const summary: ProviderBookingSummary = {
    incoming: all.filter((b) => b.tone === "incoming").length,
    to_check_in: all.filter((b) => b.status === "dropped_off" && !b.problem).length,
    stored: all.filter((b) => b.tone === "stored").length,
    waiting: all.filter((b) => b.tone === "waiting").length,
    problems: all.filter((b) => b.tone === "problem").length,
    released: all.filter((b) => b.status === "released").length,
    earned: Math.round(all.reduce((sum, b) => sum + (b.status === "released" ? (b.fee ?? 0) : 0), 0) * 100) / 100,
  };
  const items = scope === "all" ? all : all.filter((b) => b.tone !== "done");
  return { items, summary };
}

export async function listAllBookings(status?: BookingStatus): Promise<PitstopBooking[]> {
  const result = await pool.query(
    `${SELECT_BOOKING} ${status ? "WHERE b.status = $1" : ""} ORDER BY b.updated_at DESC LIMIT 300`,
    status ? [status] : []
  );
  return result.rows.map((r) => toBooking(r));
}

/** Who may see an order's bookings: its seller and buyer, drivers on it, the providers and admins. */
async function canSeeOrder(orderId: number, ctx: OrderContext): Promise<boolean> {
  if (ctx.role === "admin") return true;
  const result = await pool.query(
    `SELECT 1 FROM orders o WHERE o.id = $1 AND (o.sender_user_id = $2 OR o.receiver_user_id = $2)
     UNION SELECT 1 FROM pitstop_bookings b JOIN pitstop_storages s ON s.id = b.storage_id
       WHERE b.order_id = $1 AND (s.owner_user_id = $2 OR b.from_driver_id = $2 OR b.to_driver_id = $2)
     LIMIT 1`,
    [orderId, ctx.userId]
  );
  return (result.rowCount ?? 0) > 0;
}

export async function listOrderBookings(orderId: number, ctx: OrderContext): Promise<PitstopBooking[]> {
  if (!(await canSeeOrder(orderId, ctx))) throw new BookingError("Order not found", 404);
  const result = await pool.query(`${SELECT_BOOKING} WHERE b.order_id = $1 ORDER BY b.route_id, b.handover_index`, [orderId]);
  return result.rows.map((r) => toBooking(r));
}

export async function getBooking(id: number, ctx: OrderContext): Promise<PitstopBooking> {
  const booking = await loadBooking(id);
  const allowed =
    isProviderOrAdmin(booking, ctx) ||
    booking.from_driver.id === ctx.userId ||
    booking.to_driver.id === ctx.userId ||
    (await canSeeOrder(booking.order_id, ctx));
  if (!allowed) throw new BookingError("Booking not found", 404);
  return { ...booking, events: await loadEvents(id) };
}

// ---------------------------------------------------------------------------
// Drop-off, check-in, release
// ---------------------------------------------------------------------------

/** The outgoing driver leaves the package at the Pit-Stop because the next driver is late. */
export async function dropOff(
  bookingId: number,
  driverId: number,
  input: { condition: "good" | "damaged"; note?: string }
): Promise<PitstopBooking> {
  const booking = await loadBooking(bookingId);
  if (booking.from_driver.id !== driverId) throw new BookingError("Only the driver bringing the package can leave it here", 403);
  if (booking.status !== "reserved") throw new BookingError("This package is no longer waiting to be dropped off", 409);
  const leg = await pool.query(
    `SELECT c.leg_status, o.pickup_ready_at, o.tracking_status, s.status AS storage_status, s.quantity
     FROM route_segment_costs sc
     JOIN segment_confirmations c ON c.segment_id = sc.id
     JOIN orders o ON o.id = $3
     JOIN pitstop_storages s ON s.id = $4
     WHERE sc.route_id = $1 AND sc.segment_index = $2`,
    [booking.route_id, booking.handover_index, booking.order_id, booking.storage.id]
  );
  const row = leg.rows[0];
  if (!row || row.tracking_status === "CANCELLED") throw new BookingError("This order is not on the road", 409);
  if (row.leg_status === "not_started") {
    throw new BookingError("Mark your segment picked up or in transit before leaving the package", 409);
  }
  if (row.storage_status !== "approved") {
    throw new BookingError("This Pit-Stop is not taking packages now. Report it and keep the package with you.", 409);
  }
  const busy = await pool.query(
    `SELECT COUNT(*)::int AS n FROM pitstop_bookings WHERE storage_id = $1 AND status = ANY($2::text[])`,
    [booking.storage.id, ACTIVE]
  );
  if (Number(busy.rows[0].n) >= Number(row.quantity)) {
    throw new BookingError("This Pit-Stop is full. Report it and keep the package with you.", 409);
  }
  await pool.query(
    `UPDATE pitstop_bookings
     SET status = 'dropped_off', dropped_at = NOW(), drop_condition = $2, drop_note = $3, updated_at = NOW()
     WHERE id = $1`,
    [bookingId, input.condition, input.note?.trim() || null]
  );
  await logEvent(bookingId, "dropped_off", driverId, `Condition: ${input.condition}${input.note?.trim() ? ` · ${input.note.trim()}` : ""}`);
  await createUserNotification({
    user_id: booking.storage.owner_user_id,
    order_id: booking.order_id,
    type: "pitstop_status",
    title: `${booking.package_number} is at ${booking.storage.name}`,
    body: `${booking.from_driver.name} left the package with you. Check its number and condition, then confirm check-in.`,
    link: "/pitstop/packages",
  });
  return loadBooking(bookingId);
}

async function sendReleaseCode(booking: PitstopBooking, code: string, resent = false): Promise<void> {
  const next = await pool.query(`SELECT id FROM route_segment_costs WHERE route_id = $1 AND segment_index = $2`, [
    booking.route_id,
    booking.handover_index + 1,
  ]);
  await sendPitstopTransferMessage({
    driver_id: booking.to_driver.id,
    order_id: booking.order_id,
    route_id: booking.route_id,
    segment_index: booking.handover_index + 1,
    pitstop_name: booking.storage.name,
    pitstop_address: booking.storage.address,
    release_code: code,
    segment_id: next.rows[0] ? Number(next.rows[0].id) : null,
    booking_id: booking.id,
    package_number: booking.package_number,
    resent,
  });
}

/** The provider confirms the package is stored; the next driver gets a one-time release code. */
export async function checkIn(
  bookingId: number,
  ctx: OrderContext,
  input: { package_number: string; condition: "good" | "damaged"; compartment?: string; temperature_ok?: boolean }
): Promise<PitstopBooking> {
  const booking = await loadBooking(bookingId);
  if (!isProviderOrAdmin(booking, ctx)) throw new BookingError("Only the Pit-Stop provider can check packages in", 403);
  if (booking.status !== "dropped_off") throw new BookingError("Wait for the driver to drop the package off", 409);
  if (normalisePackageNumber(input.package_number) !== booking.package_number) {
    throw new BookingError(`That is not the package booked here. Look for ${booking.package_number}.`, 422);
  }
  const settings = await getMdtmsSettings();
  const storage = await pool.query(
    `SELECT temperature, user_rate_per_hour, system_rate_per_hour, use_system_rate FROM pitstop_storages WHERE id = $1`,
    [booking.storage.id]
  );
  const rate = storageRatePerHour(storage.rows[0], settings.storage_base_rates);
  const coldChain = booking.order.temperature === "chilled" || booking.order.temperature === "frozen";
  const problem =
    input.condition === "damaged"
      ? PROBLEM_LABELS.damaged
      : coldChain && input.temperature_ok === false
        ? PROBLEM_LABELS.temperature
        : null;
  const code = newCode();
  await pool.query(
    `UPDATE pitstop_bookings
     SET status = 'stored', stored_at = NOW(), compartment = $2, check_in_condition = $3, rate_per_hour = $4,
         release_code_hash = $5, code_attempts = 0, problem = COALESCE($6, problem),
         problem_note = CASE WHEN $6::text IS NULL THEN problem_note ELSE 'Found at check-in' END, updated_at = NOW()
     WHERE id = $1`,
    [bookingId, input.compartment?.trim() || null, input.condition, rate, hashCode(bookingId, code), problem]
  );
  await logEvent(
    bookingId,
    "checked_in",
    ctx.userId,
    [`Condition: ${input.condition}`, input.compartment?.trim() ? `Compartment ${input.compartment.trim()}` : null, coldChain ? `Temperature ${input.temperature_ok === false ? "not OK" : "OK"}` : null]
      .filter(Boolean)
      .join(" · ")
  );
  const stored = await loadBooking(bookingId);
  if (problem) await holdForPitstop(booking.order_id, `${problem}, found at check-in at ${booking.storage.name}`, ctx.userId);
  // The Pit-Stop has the package: the driver who brought it did their part.
  await noteProgress(booking.order_id);
  await sendReleaseCode(stored, code);
  await createUserNotification({
    user_id: booking.from_driver.id,
    order_id: booking.order_id,
    type: "pitstop_status",
    title: `${booking.storage.name} checked in ${booking.package_number}`,
    body: `The package is stored. ${booking.to_driver.name} has the code to collect it.`,
    link: "/inbox?tab=transfer",
  });
  const seller = await pool.query(`SELECT sender_user_id, receiver_user_id FROM orders WHERE id = $1`, [booking.order_id]);
  await notifyOrderAudience({
    order_id: booking.order_id,
    type: "pitstop_status",
    title: `Order #${booking.order_id} is at a Pit-Stop`,
    body: `${booking.from_driver.name} left it at ${booking.storage.name} for ${booking.to_driver.name}, who has been sent a collection code.`,
    seller_id: Number(seller.rows[0].sender_user_id),
    buyer_id: Number(seller.rows[0].receiver_user_id),
  });
  if (problem) await alertProblem(stored, problem, "Found at check-in", ctx.userId);
  return stored;
}

/** The provider enters the next driver's code and hands the package over. */
export async function release(bookingId: number, ctx: OrderContext, code: string): Promise<PitstopBooking> {
  const booking = await loadBooking(bookingId);
  if (!isProviderOrAdmin(booking, ctx)) throw new BookingError("Only the Pit-Stop provider can release packages", 403);
  if (booking.status !== "stored") throw new BookingError("This package is not in storage", 409);
  const row = (await pool.query(`SELECT release_code_hash, code_attempts, stored_at FROM pitstop_bookings WHERE id = $1`, [bookingId])).rows[0];
  if (Number(row.code_attempts) >= MAX_CODE_ATTEMPTS) {
    throw new BookingError("Too many wrong codes. Send the driver a new code.", 429);
  }
  if (!row.release_code_hash || hashCode(bookingId, code) !== row.release_code_hash) {
    const attempts = Number(row.code_attempts) + 1;
    await pool.query(`UPDATE pitstop_bookings SET code_attempts = $2, updated_at = NOW() WHERE id = $1`, [bookingId, attempts]);
    await logEvent(bookingId, "wrong_code", ctx.userId, `Attempt ${attempts} of ${MAX_CODE_ATTEMPTS}`);
    const left = MAX_CODE_ATTEMPTS - attempts;
    throw new BookingError(
      left > 0 ? `That code is not right. ${left} ${left === 1 ? "try" : "tries"} left.` : "That code is not right. Send the driver a new code.",
      422
    );
  }
  const releasedAt = new Date();
  const { hours, fee } = storageFee(new Date(row.stored_at), releasedAt, booking.rate_per_hour);
  await pool.query(
    `UPDATE pitstop_bookings
     SET status = 'released', released_at = $2, hours_billed = $3, fee = $4, release_code_hash = NULL, updated_at = NOW()
     WHERE id = $1`,
    [bookingId, releasedAt, hours, fee]
  );
  await pool.query(
    `UPDATE orders SET storage_fee = (
       SELECT COALESCE(SUM(fee), 0) FROM pitstop_bookings WHERE order_id = $1 AND status = 'released'
     ), updated_at = NOW() WHERE id = $1`,
    [booking.order_id]
  );
  await logEvent(bookingId, "released", ctx.userId, `To ${booking.to_driver.name} · ${hours} h × $${(booking.rate_per_hour ?? 0).toFixed(2)} = $${fee.toFixed(2)}`);

  // The next driver now has the package: their leg is in transit.
  try {
    const next = await pool.query(`SELECT id FROM route_segment_costs WHERE route_id = $1 AND segment_index = $2`, [
      booking.route_id,
      booking.handover_index + 1,
    ]);
    if (next.rows[0]) {
      const { updateSegmentLegStatus } = await import("./segment_tracking.service");
      await updateSegmentLegStatus(Number(next.rows[0].id), "in_transit", { userId: booking.to_driver.id, role: "admin" });
    }
  } catch (err) {
    console.warn("[pitstop] could not move the next leg to in transit:", err instanceof Error ? err.message : err);
  }
  await noteProgress(booking.order_id);

  const parties = await pool.query(`SELECT sender_user_id, receiver_user_id FROM orders WHERE id = $1`, [booking.order_id]);
  await notifyOrderAudience({
    order_id: booking.order_id,
    type: "pitstop_status",
    title: `Order #${booking.order_id} left ${booking.storage.name}`,
    body: `${booking.to_driver.name} collected it. Storage: ${hours} h, $${fee.toFixed(2)}.`,
    seller_id: Number(parties.rows[0].sender_user_id),
    buyer_id: Number(parties.rows[0].receiver_user_id),
    driver_ids: [booking.to_driver.id],
  });
  return loadBooking(bookingId);
}

/** A new release code for the next driver (lost code, or too many wrong tries). */
export async function resendCode(bookingId: number, ctx: OrderContext): Promise<PitstopBooking> {
  const booking = await loadBooking(bookingId);
  if (!isProviderOrAdmin(booking, ctx)) throw new BookingError("Only the Pit-Stop provider can send a new code", 403);
  if (booking.status !== "stored") throw new BookingError("This package is not in storage", 409);
  const code = newCode();
  await pool.query(
    `UPDATE pitstop_bookings SET release_code_hash = $2, code_attempts = 0, updated_at = NOW() WHERE id = $1`,
    [bookingId, hashCode(bookingId, code)]
  );
  await logEvent(bookingId, "code_resent", ctx.userId, `New code sent to ${booking.to_driver.name}`);
  await sendReleaseCode(booking, code, true);
  return loadBooking(bookingId);
}

// ---------------------------------------------------------------------------
// Problems
// ---------------------------------------------------------------------------

async function alertProblem(booking: PitstopBooking, problem: string, note: string | null, actorId: number) {
  const parties = await pool.query(`SELECT sender_user_id FROM orders WHERE id = $1`, [booking.order_id]);
  // Each person gets a link to the page they can open.
  const groups: { ids: number[]; link: string }[] = [
    { ids: [...(await listAdminUserIds()), Number(parties.rows[0]?.sender_user_id)], link: `/orders/${booking.order_id}` },
    { ids: [booking.storage.owner_user_id], link: "/pitstop/packages" },
    { ids: [booking.from_driver.id, booking.to_driver.id], link: `/confirmations/order/${booking.order_id}/tracking` },
  ];
  const told = new Set<number>([actorId]);
  for (const group of groups) {
    const ids = group.ids.filter((id) => Number.isFinite(id) && id > 0 && !told.has(id));
    ids.forEach((id) => told.add(id));
    await notifyUsers({
      user_ids: ids,
      order_id: booking.order_id,
      type: "pitstop_status",
      title: `Problem at ${booking.storage.name}: ${problem}`,
      body: `${booking.package_number} (order #${booking.order_id})${note ? `: ${note}` : "."} The System Admin will help sort it out.`,
      link: group.link,
    });
  }
}

export async function reportProblem(
  bookingId: number,
  ctx: OrderContext,
  input: { kind: ProblemKind; note?: string }
): Promise<PitstopBooking> {
  const booking = await loadBooking(bookingId);
  const involved =
    isProviderOrAdmin(booking, ctx) || booking.from_driver.id === ctx.userId || booking.to_driver.id === ctx.userId;
  if (!involved) throw new BookingError("Booking not found", 404);
  if (booking.status === "released" || booking.status === "cancelled" || booking.status === "not_needed") {
    throw new BookingError("This booking is closed", 409);
  }
  const label = PROBLEM_LABELS[input.kind];
  const note = input.note?.trim() || null;
  await pool.query(`UPDATE pitstop_bookings SET problem = $2, problem_note = $3, updated_at = NOW() WHERE id = $1`, [
    bookingId,
    label,
    note,
  ]);
  await logEvent(bookingId, "problem", ctx.userId, note ? `${label}: ${note}` : label);
  if (input.kind === "damaged" || input.kind === "temperature") {
    await holdForPitstop(booking.order_id, `${label} at ${booking.storage.name}${note ? `: ${note}` : ""}`, ctx.userId);
  }
  const updated = await loadBooking(bookingId);
  await alertProblem(updated, label, note, ctx.userId);
  return updated;
}

export async function resolveProblem(bookingId: number, ctx: OrderContext, note?: string): Promise<PitstopBooking> {
  const booking = await loadBooking(bookingId);
  if (!isProviderOrAdmin(booking, ctx)) throw new BookingError("Only the provider or the System Admin can close a problem", 403);
  if (!booking.problem) throw new BookingError("There is no open problem", 409);
  await pool.query(`UPDATE pitstop_bookings SET problem = NULL, problem_note = NULL, updated_at = NOW() WHERE id = $1`, [bookingId]);
  await logEvent(bookingId, "problem_resolved", ctx.userId, note?.trim() || booking.problem);
  return loadBooking(bookingId);
}
