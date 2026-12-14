import { Response, Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, requireAdmin, requireAuth } from "../dependencies/auth.middleware";
import { PAYMENT_TYPES } from "../models/mdtms.model";
import { PAYMENT_CURRENCY } from "../models/payments.model";
import { checkOrderPayment, startCardPayment } from "../services/cardPayment.service";
import { closeWithDeliveryCode, renewDeliveryCode } from "../services/deliveryCode.service";
import { getEarnings } from "../services/earnings.service";
import { decideMoney, getOrderMoney, letThemKeep, paidOtherwise } from "../services/moneyDecision.service";
import { BUYER_PROBLEMS, addAdminHold, liftHold, reportBuyerProblem, type BuyerProblem } from "../services/orderHold.service";
import { changePaymentType, getOrderPayment, setPaymentStatus } from "../services/payment.service";
import { cardPaymentsOn, getPaymentSettings } from "../services/paymentSettings.service";
import { getPaymentsOverview } from "../services/paymentsOverview.service";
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

const problemSchema = z.object({
  problem: z.enum(Object.keys(BUYER_PROBLEMS) as [BuyerProblem, ...BuyerProblem[]]),
  note: z.string().trim().min(5, "Say in a few words what is wrong").max(900),
});

/** The buyer reports a problem: the money that is not released yet waits for the System Admin. */
paymentsRouter.post("/orders/:id/problem", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  const parsed = problemSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Choose what is wrong and describe it", details: parsed.error.flatten().fieldErrors });
  try {
    await reportBuyerProblem(id, req.userId!, parsed.data.problem, parsed.data.note);
    res.json(await getOrderPayment(id, ctx(req)));
  } catch (err) {
    fail(res, err);
  }
});

/** For the System Admin: whose money Stripe holds, what MDTMS earned, and what needs a look. */
paymentsRouter.get("/overview", requireAdmin, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    res.json(await getPaymentsOverview());
  } catch (err) {
    fail(res, err);
  }
});

/** For the System Admin: each share of an order paid by card, and what can still be done about it. */
paymentsRouter.get("/orders/:id/money", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  try {
    res.json(await getOrderMoney(id));
  } catch (err) {
    fail(res, err);
  }
});

const decisionSchema = z.object({
  lines: z.array(z.object({ share_id: z.number().int().positive().nullable(), amount: z.number().min(0).max(1_000_000) })).max(100),
  reason: z.string().trim().min(5, "Say in a few words why").max(500),
  release_rest: z.boolean(),
});

/** The System Admin decides what the buyer gets back, and from whose share. */
paymentsRouter.post("/orders/:id/decide", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  const parsed = decisionSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Check the amounts and say why", details: parsed.error.flatten().fieldErrors });
  try {
    await decideMoney(id, req.userId!, parsed.data);
    res.json(await getOrderMoney(id));
  } catch (err) {
    fail(res, err);
  }
});

/** Money Stripe does not give back yet: the person keeps it, and MDTMS pays. */
paymentsRouter.post("/deductions/:id/keep", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid number" });
  try {
    const { order_id } = await letThemKeep(id, req.userId!);
    res.json(await getOrderMoney(order_id));
  } catch (err) {
    fail(res, err);
  }
});

const howSchema = z.object({ how: z.string().trim().min(3, "Say how you paid").max(500) });

/** The buyer's bank sent a refund back, and the admin has paid the buyer another way. */
paymentsRouter.post("/refunds/:id/paid", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid number" });
  const parsed = howSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Say how you paid the buyer", details: parsed.error.flatten().fieldErrors });
  try {
    const { order_id } = await paidOtherwise(id, req.userId!, parsed.data.how);
    res.json(await getOrderMoney(order_id));
  } catch (err) {
    fail(res, err);
  }
});

const reasonSchema = z.object({ reason: z.string().trim().min(5, "Say why").max(900) });

paymentsRouter.post("/orders/:id/hold", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  const parsed = reasonSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Say why the money is held", details: parsed.error.flatten().fieldErrors });
  try {
    await addAdminHold(id, req.userId!, parsed.data.reason);
    res.json(await getOrderMoney(id));
  } catch (err) {
    fail(res, err);
  }
});

const liftSchema = z.object({ note: z.string().trim().min(3, "Say what you decided").max(900) });

paymentsRouter.post("/holds/:id/lift", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid hold id" });
  const parsed = liftSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Say what you decided", details: parsed.error.flatten().fieldErrors });
  try {
    const { order_id } = await liftHold(id, req.userId!, parsed.data.note);
    res.json(await getOrderMoney(order_id));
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
