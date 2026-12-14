import { Response, Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, requireAuth } from "../dependencies/auth.middleware";
import { PAYMENT_TYPES } from "../models/mdtms.model";
import { PAYMENT_CURRENCY } from "../models/payments.model";
import { checkOrderPayment, startCardPayment } from "../services/cardPayment.service";
import { closeWithDeliveryCode, renewDeliveryCode } from "../services/deliveryCode.service";
import { getEarnings } from "../services/earnings.service";
import { changePaymentType, getOrderPayment, setPaymentStatus } from "../services/payment.service";
import { cardPaymentsOn, getPaymentSettings } from "../services/paymentSettings.service";
import { getStripeGateway } from "../services/stripeGateway.service";
import { sendPaymentError } from "./payouts.routes";

/** Draft: Review Payment, paying by card, and earnings per participant. */
export const paymentsRouter = Router();
paymentsRouter.use(requireAuth);

const fail = (res: Response, err: unknown) => sendPaymentError(res, err, "Payment request failed");

function idParam(value: string | undefined): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function ctx(req: AuthenticatedRequest) {
  return { userId: req.userId!, role: req.userRole ?? "sender" };
}

/** Whether buyers can pay by card inside MDTMS, and the currency new prices start in. */
paymentsRouter.get("/options", async (_req: AuthenticatedRequest, res: Response) => {
  try {
    res.json({
      card_payments: await cardPaymentsOn(),
      currency: PAYMENT_CURRENCY,
      mode: getStripeGateway()?.mode ?? null,
      default_currency: (await getPaymentSettings()).default_currency,
    });
  } catch (err) {
    fail(res, err);
  }
});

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

/** The buyer pays: answers with the address of Stripe's payment page. */
paymentsRouter.post("/orders/:id/card", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  try {
    res.json(await startCardPayment(id, req.userId!));
  } catch (err) {
    fail(res, err);
  }
});

/** The buyer is back from Stripe's page. */
paymentsRouter.post("/orders/:id/card/check", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  try {
    await checkOrderPayment(id, req.userId!);
    res.json(await getOrderPayment(id, ctx(req)));
  } catch (err) {
    fail(res, err);
  }
});

const codeSchema = z.object({ code: z.string().trim().regex(/^\d{6}$/) });

/** The last driver, or the seller of a pick-up order, closes the order with the buyer's code. */
paymentsRouter.post("/orders/:id/code", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  const parsed = codeSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Enter the six digits the buyer gives you" });
  try {
    await closeWithDeliveryCode(id, ctx(req), parsed.data.code);
    res.json({ delivered: true });
  } catch (err) {
    fail(res, err);
  }
});

/** The buyer asks for a new code. */
paymentsRouter.post("/orders/:id/code/new", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  try {
    await renewDeliveryCode(id, req.userId!);
    res.json(await getOrderPayment(id, ctx(req)));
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
