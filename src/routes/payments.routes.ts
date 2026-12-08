import { Response, Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, requireAuth } from "../dependencies/auth.middleware";
import { PAYMENT_TYPES } from "../models/mdtms.model";
import { EarningsError, getEarnings } from "../services/earnings.service";
import { OrderError } from "../services/order.service";
import { changePaymentType, getOrderPayment, setPaymentStatus } from "../services/payment.service";

/** Draft: Review Payment (record-only) and earnings per participant. */
export const paymentsRouter = Router();
paymentsRouter.use(requireAuth);

function fail(res: Response, err: unknown) {
  if (err instanceof OrderError || err instanceof EarningsError) return res.status(err.status).json({ error: err.message });
  console.error("[payments]", err);
  return res.status(500).json({ error: err instanceof Error ? err.message : "Payment request failed" });
}

function idParam(value: string | undefined): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function ctx(req: AuthenticatedRequest) {
  return { userId: req.userId!, role: req.userRole ?? "sender" };
}

paymentsRouter.get("/orders/:id", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  try {
    res.json(await getOrderPayment(id, ctx(req)));
  } catch (err) {
    fail(res, err);
  }
});

const typeSchema = z.object({ payment_type: z.enum(PAYMENT_TYPES) });

paymentsRouter.patch("/orders/:id/type", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  const parsed = typeSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Choose a payment type", details: parsed.error.flatten().fieldErrors });
  try {
    res.json(await changePaymentType(id, ctx(req), parsed.data.payment_type));
  } catch (err) {
    fail(res, err);
  }
});

const statusSchema = z.object({
  status: z.enum(["unpaid", "paid", "refunded"]),
  note: z.string().max(500).optional(),
});

paymentsRouter.patch("/orders/:id/status", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  const parsed = statusSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Choose a payment status", details: parsed.error.flatten().fieldErrors });
  try {
    res.json(await setPaymentStatus(id, ctx(req), parsed.data.status, parsed.data.note));
  } catch (err) {
    fail(res, err);
  }
});

paymentsRouter.get("/earnings", async (req: AuthenticatedRequest, res: Response) => {
  const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  try {
    res.json(await getEarnings(ctx(req), { from: text(req.query.from), to: text(req.query.to), group: text(req.query.group) }));
  } catch (err) {
    fail(res, err);
  }
});
