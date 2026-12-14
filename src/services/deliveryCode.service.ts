import { pool } from "../database";
import { newDeliveryCode } from "./cardPayment.service";
import { inTransaction } from "./ledger.service";
import { OrderError, getOrderById, type OrderContext } from "./order.service";
import { markDelivered } from "./order_status.service";
import { finishCollection } from "./productOrder.service";

/**
 * The buyer's delivery code on an order paid by card: six digits only the
 * buyer sees. Whoever hands over the goods types them in. That proves the
 * buyer has the goods and closes the order, so the people who earned money on
 * it can be paid. The buyer can also confirm on the order's page instead.
 */

const MAX_TRIES = 5;
const OPEN_FOR_COLLECTION = new Set(["CONFIRMED", "PICKUP_AVAILABLE"]);

/** The driver who brings the goods to the buyer. */
async function lastDriver(orderId: number): Promise<{ id: number; started: boolean } | null> {
  const result = await pool.query(
    `SELECT c.transporter_id, c.leg_status
     FROM route_selections rs
     JOIN route_segment_costs sc ON sc.route_id = rs.selected_route_id
     JOIN segment_confirmations c ON c.segment_id = sc.id
     WHERE rs.order_id = $1 AND rs.route_purpose = 'standard' AND rs.status = 'confirmed'
     ORDER BY sc.segment_index DESC LIMIT 1`,
    [orderId]
  );
  const row = result.rows[0];
  return row ? { id: Number(row.transporter_id), started: String(row.leg_status) !== "not_started" } : null;
}

/** The last driver, or the seller of a pick-up order, closes the order with the buyer's code. */
export async function closeWithDeliveryCode(orderId: number, ctx: OrderContext, code: string): Promise<void> {
  const order = await getOrderById(orderId, ctx);
  if (!order) throw new OrderError("Order not found", 404);
  if (!order.card_payment || order.payment_status !== "paid") throw new OrderError("This order has no delivery code", 409);
  const pickup = order.shipping_method === "pickup";
  if (pickup) {
    if (ctx.role !== "sender" || order.sender_user_id !== ctx.userId) throw new OrderError("Only the seller enters the code of this order", 403);
    if (!OPEN_FOR_COLLECTION.has(order.tracking_status)) throw new OrderError("This order is already closed", 409);
  } else {
    const driver = await lastDriver(orderId);
    if (ctx.role !== "driver" || driver?.id !== ctx.userId) {
      throw new OrderError("Only the driver who brings the goods to the buyer enters the code", 403);
    }
    if (["DELIVERED", "CANCELLED"].includes(order.tracking_status)) throw new OrderError("This order is already closed", 409);
    if (!driver.started) throw new OrderError("Mark the goods as with you first. The buyer gives you the code when you arrive.", 409);
  }

  const left = await inTransaction(async (client) => {
    const found = await client.query(`SELECT code, attempts FROM delivery_codes WHERE order_id = $1 FOR UPDATE`, [orderId]);
    const row = found.rows[0];
    if (!row) throw new OrderError("This order has no delivery code", 409);
    const tries = Number(row.attempts);
    if (tries >= MAX_TRIES) return 0;
    if (String(row.code) === code) {
      await client.query(`UPDATE delivery_codes SET used_at = NOW() WHERE order_id = $1`, [orderId]);
      return null;
    }
    await client.query(`UPDATE delivery_codes SET attempts = attempts + 1 WHERE order_id = $1`, [orderId]);
    return MAX_TRIES - tries - 1;
  });
  if (left === 0) {
    throw new OrderError("Too many wrong codes. Ask the buyer to make a new code on the order's page, or to confirm there that they have the goods.", 429);
  }
  if (left != null) throw new OrderError(`That is not the buyer's code. You have ${left} ${left === 1 ? "try" : "tries"} left.`, 422);

  if (pickup) await finishCollection(order, ctx);
  else await markDelivered(orderId, ctx.userId);
}

/** The buyer makes a new code, for example after too many wrong ones. */
export async function renewDeliveryCode(orderId: number, buyerId: number): Promise<void> {
  const result = await pool.query(
    `UPDATE delivery_codes d SET code = $3, attempts = 0, used_at = NULL, created_at = NOW()
     FROM orders o
     WHERE o.id = d.order_id AND d.order_id = $1 AND o.receiver_user_id = $2 AND o.tracking_status NOT IN ('DELIVERED', 'CANCELLED')`,
    [orderId, buyerId, newDeliveryCode()]
  );
  if (!result.rowCount) throw new OrderError("This order has no delivery code", 404);
}
