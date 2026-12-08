import { pool } from "../database";
import { createUserNotification, listAdminUserIds, notifyUsers } from "./notification.service";
import type { OrderContext } from "./order.service";

/**
 * Ratings (Draft WP12). After delivery the buyer and the seller rate each
 * driver who carried the package and each Pit-Stop that held it, from 1 to 5
 * with an optional comment. A rater may change their rating later. Drivers
 * and Pit-Stop providers see what they were given; the System Admin sees all.
 */
export class RatingError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export const RATING_TARGET_TYPES = ["driver", "pitstop"] as const;
export type RatingTargetType = (typeof RATING_TARGET_TYPES)[number];
export type RaterRole = "seller" | "buyer";

export interface MyRating {
  score: number;
  comment: string | null;
  updated_at: string;
}

export interface RatingTarget {
  target_type: RatingTargetType;
  /** The driver's account id, or the Pit-Stop's storage id. */
  target_id: number;
  name: string;
  detail: string;
  my_rating: MyRating | null;
}

export interface RatingEntry {
  id: number;
  order_id: number;
  order_title: string;
  target_type: RatingTargetType;
  target_user_id: number;
  target_name: string;
  storage_id: number | null;
  storage_name: string | null;
  rater_role: RaterRole;
  rater_name: string;
  score: number;
  comment: string | null;
  created_at: string;
  updated_at: string;
}

export interface OrderRatings {
  order_id: number;
  /** How the viewer rates this order; null for the System Admin. */
  rater_role: RaterRole | null;
  can_rate: boolean;
  /** Why the seller or buyer cannot rate yet. */
  waiting_reason: string | null;
  targets: RatingTarget[];
  /** The System Admin sees every rating on the order; the others see their own in targets. */
  ratings: RatingEntry[];
}

export interface RatingSummary {
  average: number | null;
  count: number;
  /** How many ratings gave 1, 2, 3, 4 and 5. */
  by_score: number[];
}

export interface RatingsReceived {
  driver: { summary: RatingSummary; items: RatingEntry[] };
  pitstop: { summary: RatingSummary; items: RatingEntry[] };
}

interface OrderRow {
  id: number;
  sender_user_id: number;
  receiver_user_id: number;
  tracking_status: string;
  deleted: boolean;
  title: string;
}

async function loadOrder(orderId: number): Promise<OrderRow> {
  const result = await pool.query(
    `SELECT o.id, o.sender_user_id, o.receiver_user_id, o.tracking_status, o.deleted_at IS NOT NULL AS deleted,
            COALESCE(p.name, NULLIF(o.package_description, ''), 'Order #' || o.id) AS title
     FROM orders o LEFT JOIN products p ON p.id = o.product_id
     WHERE o.id = $1`,
    [orderId]
  );
  const row = result.rows[0];
  if (!row) throw new RatingError("Order not found", 404);
  return {
    id: Number(row.id),
    sender_user_id: Number(row.sender_user_id),
    receiver_user_id: Number(row.receiver_user_id),
    tracking_status: String(row.tracking_status),
    deleted: Boolean(row.deleted),
    title: String(row.title),
  };
}

function raterRoleFor(order: OrderRow, ctx: OrderContext): RaterRole | null {
  if (ctx.role === "sender" && order.sender_user_id === ctx.userId) return "seller";
  if (ctx.role === "receiver" && order.receiver_user_id === ctx.userId) return "buyer";
  return null;
}

/** "Leg 2 of 3", "Legs 1 and 3 of 3", or "The whole way" for a one-leg route. */
export function legsText(legs: number[], total: number): string {
  if (total <= 1) return "The whole way";
  const sorted = [...new Set(legs)].sort((a, b) => a - b).map((n) => n + 1);
  if (sorted.length === 1) return `Leg ${sorted[0]} of ${total}`;
  const head = sorted.slice(0, -1).join(", ");
  return `Legs ${head} and ${sorted[sorted.length - 1]} of ${total}`;
}

interface TargetRow {
  target_type: RatingTargetType;
  target_id: number;
  target_user_id: number;
  name: string;
  detail: string;
}

/** Drivers who carried a leg of the confirmed route, and Pit-Stops that held the package. */
async function deliveryTargets(orderId: number): Promise<TargetRow[]> {
  const [legs, stops] = await Promise.all([
    pool.query(
      `SELECT sc.transporter_id AS user_id, u.full_name, sc.segment_index,
              (SELECT COUNT(*)::int FROM route_segment_costs x WHERE x.route_id = sc.route_id) AS total
       FROM route_selections rs
       JOIN route_segment_costs sc ON sc.route_id = rs.selected_route_id
       JOIN segment_confirmations c ON c.segment_id = sc.id AND c.status = 'accepted'
       JOIN users u ON u.id = sc.transporter_id
       WHERE rs.order_id = $1 AND rs.status = 'confirmed'
       ORDER BY sc.segment_index`,
      [orderId]
    ),
    pool.query(
      `SELECT b.storage_id, MIN(b.handover_index) AS first_handover, s.name, s.company_name, s.address,
              s.owner_user_id, u.full_name AS owner_name
       FROM pitstop_bookings b
       JOIN pitstop_storages s ON s.id = b.storage_id
       JOIN users u ON u.id = s.owner_user_id
       WHERE b.order_id = $1 AND b.status IN ('dropped_off', 'stored', 'released')
       GROUP BY b.storage_id, s.name, s.company_name, s.address, s.owner_user_id, u.full_name
       ORDER BY first_handover`,
      [orderId]
    ),
  ]);

  const drivers = new Map<number, { name: string; legs: number[]; total: number }>();
  for (const r of legs.rows) {
    const id = Number(r.user_id);
    const entry = drivers.get(id) ?? { name: String(r.full_name ?? ""), legs: [], total: Number(r.total ?? 1) };
    entry.legs.push(Number(r.segment_index));
    drivers.set(id, entry);
  }
  const targets: TargetRow[] = [...drivers.entries()].map(([id, d]) => ({
    target_type: "driver",
    target_id: id,
    target_user_id: id,
    name: d.name || `Driver #${id}`,
    detail: legsText(d.legs, d.total),
  }));
  for (const s of stops.rows) {
    const provider = String(s.company_name ?? "").trim() || String(s.owner_name ?? "");
    const address = String(s.address ?? "").trim();
    targets.push({
      target_type: "pitstop",
      target_id: Number(s.storage_id),
      target_user_id: Number(s.owner_user_id),
      name: String(s.name ?? "").trim() || "Pit-Stop",
      detail: [provider, address].filter(Boolean).join(" · "),
    });
  }
  return targets;
}

const ENTRY_SELECT = `
  SELECT r.*, ru.full_name AS rater_name, tu.full_name AS target_name,
         COALESCE(s.name, r.storage_name) AS current_storage_name,
         COALESCE(p.name, NULLIF(o.package_description, ''), 'Order #' || o.id) AS order_title
  FROM ratings r
  JOIN orders o ON o.id = r.order_id
  LEFT JOIN products p ON p.id = o.product_id
  JOIN users ru ON ru.id = r.rater_user_id
  JOIN users tu ON tu.id = r.target_user_id
  LEFT JOIN pitstop_storages s ON s.id = r.storage_id`;

function toEntry(r: Record<string, unknown>): RatingEntry {
  return {
    id: Number(r.id),
    order_id: Number(r.order_id),
    order_title: String(r.order_title ?? ""),
    target_type: String(r.target_type) as RatingTargetType,
    target_user_id: Number(r.target_user_id),
    target_name: String(r.target_name ?? ""),
    storage_id: r.storage_id == null ? null : Number(r.storage_id),
    storage_name: r.current_storage_name == null ? null : String(r.current_storage_name),
    rater_role: String(r.rater_role) as RaterRole,
    rater_name: String(r.rater_name ?? ""),
    score: Number(r.score),
    comment: r.comment == null ? null : String(r.comment),
    created_at: new Date(String(r.created_at)).toISOString(),
    updated_at: new Date(String(r.updated_at)).toISOString(),
  };
}

export async function getOrderRatings(orderId: number, ctx: OrderContext): Promise<OrderRatings> {
  const order = await loadOrder(orderId);
  const isAdmin = ctx.role === "admin";
  const role = raterRoleFor(order, ctx);
  if (!isAdmin && (!role || order.deleted)) throw new RatingError("Order not found", 404);

  if (isAdmin) {
    const all = await pool.query(`${ENTRY_SELECT} WHERE r.order_id = $1 ORDER BY r.created_at, r.id`, [orderId]);
    return {
      order_id: orderId,
      rater_role: null,
      can_rate: false,
      waiting_reason: null,
      targets: [],
      ratings: all.rows.map(toEntry),
    };
  }

  const delivered = order.tracking_status === "DELIVERED";
  if (!delivered) {
    return {
      order_id: orderId,
      rater_role: role,
      can_rate: false,
      waiting_reason: "You can rate the drivers and Pit-Stops once the order is delivered.",
      targets: [],
      ratings: [],
    };
  }

  const [targets, mine] = await Promise.all([
    deliveryTargets(orderId),
    pool.query(`SELECT * FROM ratings WHERE order_id = $1 AND rater_user_id = $2`, [orderId, ctx.userId]),
  ]);
  const visible = targets.filter((t) => t.target_user_id !== ctx.userId);
  return {
    order_id: orderId,
    rater_role: role,
    can_rate: visible.length > 0,
    waiting_reason: null,
    targets: visible.map((t) => {
      const row = mine.rows.find((m) =>
        t.target_type === "driver"
          ? m.target_type === "driver" && Number(m.target_user_id) === t.target_id
          : m.target_type === "pitstop" && Number(m.storage_id) === t.target_id
      );
      return {
        target_type: t.target_type,
        target_id: t.target_id,
        name: t.name,
        detail: t.detail,
        my_rating: row
          ? {
              score: Number(row.score),
              comment: row.comment == null ? null : String(row.comment),
              updated_at: new Date(row.updated_at).toISOString(),
            }
          : null,
      };
    }),
    ratings: [],
  };
}

export interface RateInput {
  target_type: RatingTargetType;
  target_id: number;
  score: number;
  comment?: string | null;
}

export async function rateOrder(orderId: number, ctx: OrderContext, input: RateInput): Promise<OrderRatings> {
  const order = await loadOrder(orderId);
  const role = raterRoleFor(order, ctx);
  if (!role || order.deleted) {
    if (ctx.role === "admin") throw new RatingError("Only the buyer and the seller rate the drivers and Pit-Stops", 403);
    throw new RatingError("Order not found", 404);
  }
  if (order.tracking_status !== "DELIVERED") {
    throw new RatingError("You can rate the drivers and Pit-Stops once the order is delivered", 409);
  }
  if (!Number.isInteger(input.score) || input.score < 1 || input.score > 5) {
    throw new RatingError("Choose 1 to 5 stars", 400);
  }

  const target = (await deliveryTargets(orderId)).find(
    (t) => t.target_type === input.target_type && t.target_id === input.target_id
  );
  if (!target) {
    throw new RatingError(
      input.target_type === "driver" ? "This driver did not carry this order" : "This Pit-Stop did not hold this package",
      404
    );
  }
  if (target.target_user_id === ctx.userId) throw new RatingError("You cannot rate yourself", 403);

  const comment = input.comment?.trim().slice(0, 500) || null;
  const keyColumn = target.target_type === "driver" ? "target_user_id" : "storage_id";
  const prior = await pool.query(
    `SELECT id, score, comment FROM ratings
     WHERE order_id = $1 AND rater_user_id = $2 AND target_type = $3 AND ${keyColumn} = $4`,
    [orderId, ctx.userId, target.target_type, target.target_id]
  );
  const before = prior.rows[0];

  if (before) {
    const sameScore = Number(before.score) === input.score;
    const sameComment = (before.comment ?? null) === comment;
    if (sameScore && sameComment) return getOrderRatings(orderId, ctx);
    await pool.query(`UPDATE ratings SET score = $2, comment = $3, updated_at = NOW() WHERE id = $1`, [
      before.id,
      input.score,
      comment,
    ]);
    if (!sameScore) await tellTarget(order, role, target, input.score, comment, Number(before.score));
  } else {
    try {
      await pool.query(
        `INSERT INTO ratings (order_id, rater_user_id, rater_role, target_type, target_user_id, storage_id, storage_name, score, comment)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          orderId,
          ctx.userId,
          role,
          target.target_type,
          target.target_user_id,
          target.target_type === "pitstop" ? target.target_id : null,
          target.target_type === "pitstop" ? target.name : null,
          input.score,
          comment,
        ]
      );
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        throw new RatingError("You just rated this. Reload to change it.", 409);
      }
      throw err;
    }
    await tellTarget(order, role, target, input.score, comment, null);
  }
  return getOrderRatings(orderId, ctx);
}

async function tellTarget(
  order: OrderRow,
  role: RaterRole,
  target: TargetRow,
  score: number,
  comment: string | null,
  previous: number | null
): Promise<void> {
  const who = role === "buyer" ? "The buyer" : "The seller";
  const what =
    target.target_type === "driver"
      ? `your delivery of ${order.title} (order #${order.id})`
      : `${target.name} for ${order.title} (order #${order.id})`;
  const said = comment ? `: “${comment.length > 140 ? `${comment.slice(0, 137)}…` : comment}”` : ".";
  await createUserNotification({
    user_id: target.target_user_id,
    order_id: order.id,
    type: "rating",
    title: previous == null ? `New rating: ${score} of 5` : `Rating changed to ${score} of 5`,
    body:
      previous == null
        ? `${who} rated ${what} ${score} of 5${said}`
        : `${who} changed their rating of ${what} from ${previous} to ${score} of 5${said}`,
    link: "/ratings",
  });

  // A low score is worth a look from the System Admin.
  if (score <= 2) {
    const subject = target.target_type === "driver" ? `driver ${target.name}` : `Pit-Stop ${target.name}`;
    await notifyUsers({
      user_ids: await listAdminUserIds(),
      order_id: order.id,
      type: "rating",
      title: `Low rating for ${target.target_type === "driver" ? "a driver" : "a Pit-Stop"}`,
      body: `${who} gave ${subject} ${score} of 5 on order #${order.id}${said}`,
      link: `/admin/users/${target.target_user_id}?tab=${target.target_type === "driver" ? "driver" : "pitstop"}`,
      exclude_user_id: target.target_user_id,
    });
  }
}

export async function ratingSummary(userId: number, targetType: RatingTargetType): Promise<RatingSummary> {
  const result = await pool.query(
    `SELECT score, COUNT(*)::int AS n FROM ratings
     WHERE target_user_id = $1 AND target_type = $2
     GROUP BY score`,
    [userId, targetType]
  );
  const byScore = [0, 0, 0, 0, 0];
  let total = 0;
  let sum = 0;
  for (const r of result.rows) {
    const score = Number(r.score);
    const n = Number(r.n);
    if (score >= 1 && score <= 5) byScore[score - 1] = n;
    total += n;
    sum += score * n;
  }
  return {
    average: total > 0 ? Math.round((sum / total) * 10) / 10 : null,
    count: total,
    by_score: byScore,
  };
}

export async function ratingsFor(userId: number, targetType: RatingTargetType, limit = 50): Promise<RatingEntry[]> {
  const result = await pool.query(
    `${ENTRY_SELECT} WHERE r.target_user_id = $1 AND r.target_type = $2
     ORDER BY r.updated_at DESC, r.id DESC LIMIT $3`,
    [userId, targetType, Math.min(Math.max(limit, 1), 200)]
  );
  return result.rows.map(toEntry);
}

/** What a driver or Pit-Stop provider was given, newest first. */
export async function ratingsReceived(userId: number): Promise<RatingsReceived> {
  const [driverSummary, driverItems, pitstopSummary, pitstopItems] = await Promise.all([
    ratingSummary(userId, "driver"),
    ratingsFor(userId, "driver"),
    ratingSummary(userId, "pitstop"),
    ratingsFor(userId, "pitstop"),
  ]);
  return {
    driver: { summary: driverSummary, items: driverItems },
    pitstop: { summary: pitstopSummary, items: pitstopItems },
  };
}
