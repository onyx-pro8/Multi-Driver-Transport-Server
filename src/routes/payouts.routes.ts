import { Response, Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, requireAdmin, requireAuth } from "../dependencies/auth.middleware";
import {
  getPayoutState,
  listPayees,
  openPayoutDashboard,
  refreshPayoutAccount,
  setPayoutExempt,
  startPayoutRegistration,
} from "../services/payoutAccount.service";
import { StripeCallError } from "../services/stripeGateway.service";

/** Registration for payouts, for the person themselves and for the admin. */
export const payoutsRouter = Router();
payoutsRouter.use(requireAuth);

/** MDTMS's own errors carry a status and a text for people; anything else is only logged. */
export function sendPaymentError(res: Response, err: unknown, fallback: string) {
  const status = err instanceof Error ? (err as Error & { status?: unknown }).status : undefined;
  if (typeof status === "number") return res.status(status).json({ error: (err as Error).message });
  if (err instanceof StripeCallError) {
    console.error("[stripe]", err.code ?? "", err.message);
    return res.status(502).json({ error: "Stripe did not answer as expected. Please try again in a minute." });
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
