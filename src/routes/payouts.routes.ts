import { Response, Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, requireAdmin, requireAuth } from "../dependencies/auth.middleware";
import { getWithdrawOffer, withdraw } from "../services/payout.service";
import {
  getPayoutState,
  listPayees,
  openPayoutDashboard,
  refreshPayoutAccount,
  setPayoutExempt,
  startPayoutRegistration,
} from "../services/payoutAccount.service";
import { buildStatement, getPersonMoney } from "../services/personMoney.service";
import { StripeCallError, rememberRefusal } from "../services/stripeGateway.service";
import { sendWithdrawCode } from "../services/withdrawCheck.service";

/** Registration for payouts, earnings and withdrawals, for the person themselves; the list of people for the admin. */
export const payoutsRouter = Router();
payoutsRouter.use(requireAuth);

/** MDTMS's own errors carry a status and a text for people; anything else is only logged. */
export function sendPaymentError(res: Response, err: unknown, fallback: string) {
  const status = err instanceof Error ? (err as Error & { status?: unknown }).status : undefined;
  if (typeof status === "number") return res.status(status).json({ error: (err as Error).message });
  if (err instanceof StripeCallError) {
    console.error("[stripe]", err.code ?? "", err.message);
    if (err.outcome === "unknown") return res.status(502).json({ error: "Stripe did not answer as expected. Please try again in a minute." });
    rememberRefusal(err);
    return res.status(502).json({ error: "Stripe did not accept this. If it happens again, tell the System Admin, who sees the reason on the Payments page under Setup." });
  }
  console.error(`[payments] ${fallback}:`, err);
  return res.status(500).json({ error: fallback });
}

payoutsRouter.get("/me", async (req: AuthenticatedRequest, res: Response) => {
  try {
    res.json(await getPayoutState(req.userId!));
  } catch (err) {
    sendPaymentError(res, err, "Could not load your payout registration");
  }
});

const registerSchema = z.object({ accept_terms: z.boolean().optional() });

payoutsRouter.post("/register", async (req: AuthenticatedRequest, res: Response) => {
  const parsed = registerSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Validation failed" });
  try {
    res.json(await startPayoutRegistration(req.userId!, parsed.data.accept_terms === true));
  } catch (err) {
    sendPaymentError(res, err, "Could not open the registration");
  }
});

payoutsRouter.post("/refresh", async (req: AuthenticatedRequest, res: Response) => {
  try {
    res.json(await refreshPayoutAccount(req.userId!));
  } catch (err) {
    sendPaymentError(res, err, "Could not check your registration");
  }
});

payoutsRouter.post("/dashboard", async (req: AuthenticatedRequest, res: Response) => {
  try {
    res.json(await openPayoutDashboard(req.userId!));
  } catch (err) {
    sendPaymentError(res, err, "Could not open Stripe");
  }
});

/** What the person earned on each job, where that money is, and their payouts. */
payoutsRouter.get("/money", async (req: AuthenticatedRequest, res: Response) => {
  try {
    res.json(await getPersonMoney(req.userId!));
  } catch (err) {
    sendPaymentError(res, err, "Could not load your money");
  }
});

const statementSchema = z
  .object({ from: z.string().date(), to: z.string().date() })
  .refine((range) => range.from <= range.to, { message: "The first day comes after the last one" });

/** The same as a file for spreadsheets, for the days the person picks. */
payoutsRouter.get("/statement", async (req: AuthenticatedRequest, res: Response) => {
  const parsed = statementSchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: "Choose the first and the last day" });
  try {
    const { from, to } = parsed.data;
    const file = await buildStatement(req.userId!, { from, to });
    res.attachment(`mdtms-statement-${from}-to-${to}.csv`).type("text/csv; charset=utf-8").send(file);
  } catch (err) {
    sendPaymentError(res, err, "Could not make the statement");
  }
});

/** What would go to the bank now, shown before the person confirms. */
payoutsRouter.get("/withdraw", async (req: AuthenticatedRequest, res: Response) => {
  try {
    res.json(await getWithdrawOffer(req.userId!));
  } catch (err) {
    sendPaymentError(res, err, "Could not look up your money");
  }
});

payoutsRouter.post("/withdraw/code", async (req: AuthenticatedRequest, res: Response) => {
  try {
    res.json({ sent: await sendWithdrawCode(req.userId!) });
  } catch (err) {
    sendPaymentError(res, err, "Could not send the code");
  }
});

const withdrawSchema = z.union([
  z.object({ code: z.string().trim().regex(/^\d{6}$/) }),
  z.object({ password: z.string().min(1).max(200) }),
]);

payoutsRouter.post("/withdraw", async (req: AuthenticatedRequest, res: Response) => {
  const parsed = withdrawSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Type the 6 digits of the code, or your password" });
  try {
    res.json(await withdraw(req.userId!, parsed.data));
  } catch (err) {
    sendPaymentError(res, err, "Could not start the withdrawal");
  }
});

const listSchema = z.object({
  q: z.string().trim().max(100).optional(),
  show: z.enum(["all", "active", "waiting", "blocked", "exempt"]).optional(),
  page: z.coerce.number().int().min(1).max(10_000).optional(),
});

payoutsRouter.get("/people", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = listSchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: "Validation failed" });
  try {
    res.json(await listPayees(parsed.data));
  } catch (err) {
    sendPaymentError(res, err, "Could not load the list");
  }
});

payoutsRouter.get("/people/:id", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid account id" });
  try {
    res.json(await getPayoutState(id));
  } catch (err) {
    sendPaymentError(res, err, "Could not load the registration");
  }
});

const exemptSchema = z.object({ exempt: z.boolean(), note: z.string().max(500).optional() });

payoutsRouter.patch("/people/:id/exempt", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid account id" });
  const parsed = exemptSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Validation failed" });
  try {
    res.json(await setPayoutExempt(id, req.userId!, parsed.data.exempt, parsed.data.note ?? ""));
  } catch (err) {
    sendPaymentError(res, err, "Could not save");
  }
});
