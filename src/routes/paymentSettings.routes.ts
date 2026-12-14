import { Response, Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, requireAdmin, requireAuth } from "../dependencies/auth.middleware";
import { WEEKDAYS, type PaymentSettings } from "../models/payments.model";
import { logAdminAction } from "../services/adminAudit.service";
import { RUN_HOUR, runDates, startWithNextPayoutDay } from "../services/payout.service";
import { currencyOverview, switchToCanadianDollars } from "../services/platformCurrency.service";
import {
  PaymentSettingsError,
  checkStripeConnection,
  getPaymentSettings,
  updatePaymentSettings,
} from "../services/paymentSettings.service";
import { STRIPE_EVENTS } from "../services/stripeEvents.service";

const LABELS: Record<Exclude<keyof PaymentSettings, "payouts_required_since" | "default_currency">, string> = {
  payouts_required: "payout registration",
  grace_days: "days to register",
  card_payments: "card payments",
  platform_fee_fixed: "platform fee (amount)",
  platform_fee_percent: "platform fee (percent)",
  seller_hold_hours: "seller release time",
  service_hold_hours: "driver and Pit-Stop release time",
  storage_limit_hours: "storage limit",
  weekly_payouts: "weekly payouts",
  payout_weekday: "payout day",
  minimum_payout: "smallest payout",
};

/** The rules, with the day and the hour (in Toronto) of the next weekly payouts. */
const withNextPayouts = (settings: PaymentSettings) => ({
  ...settings,
  next_payout_on: settings.weekly_payouts ? runDates(new Date(), settings.payout_weekday).next : null,
  payout_hour: RUN_HOUR,
});

/** The admin's payment and payout rules. */
export const paymentSettingsRouter = Router();
paymentSettingsRouter.use(requireAuth, requireAdmin);

paymentSettingsRouter.get("/", async (_req: AuthenticatedRequest, res: Response) => {
  try {
    res.json(withNextPayouts(await getPaymentSettings({ fresh: true })));
  } catch (err) {
    console.error("[payments] settings not loaded:", err);
    res.status(500).json({ error: "Could not load the payment settings" });
  }
});

paymentSettingsRouter.get("/connection", async (_req: AuthenticatedRequest, res: Response) => {
  try {
    // With what to choose for each of the two webhook endpoints at Stripe.
    const webhook_events = { account: Object.keys(STRIPE_EVENTS.account), connect: Object.keys(STRIPE_EVENTS.connect) };
    res.json({ ...(await checkStripeConnection()), webhook_events });
  } catch (err) {
    console.error("[payments] connection check failed:", err);
    res.status(500).json({ error: "Could not check the Stripe connection" });
  }
});

paymentSettingsRouter.get("/currency", async (_req: AuthenticatedRequest, res: Response) => {
  try {
    res.json(await currencyOverview());
  } catch (err) {
    console.error("[payments] currency overview failed:", err);
    res.status(500).json({ error: "Could not count the prices" });
  }
});

/** Every price in US dollars becomes Canadian dollars, with the same number. */
paymentSettingsRouter.post("/currency", async (req: AuthenticatedRequest, res: Response) => {
  try {
    res.json(await switchToCanadianDollars(req.userId!));
  } catch (err) {
    console.error("[payments] currency switch failed:", err);
    res.status(500).json({ error: "Could not switch the prices" });
  }
});

const patchSchema = z
  .object({
    payouts_required: z.boolean(),
    grace_days: z.number().int().min(0).max(90),
    card_payments: z.boolean(),
    platform_fee_fixed: z.number().min(0).max(1000).nullable(),
    platform_fee_percent: z.number().min(0).max(50).nullable(),
    seller_hold_hours: z.number().int().min(0).max(720),
    service_hold_hours: z.number().int().min(0).max(720),
    storage_limit_hours: z.number().int().min(1).max(168),
    weekly_payouts: z.boolean(),
    payout_weekday: z.enum(WEEKDAYS),
    minimum_payout: z.number().min(1).max(1000),
  })
  .partial()
  .strict();

paymentSettingsRouter.patch("/", async (req: AuthenticatedRequest, res: Response) => {
  const parsed = patchSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: "Validation failed", details: parsed.error.flatten().fieldErrors });
  }
  try {
    const before = await getPaymentSettings({ fresh: true });
    const { payout_weekday } = parsed.data;
    if (payout_weekday && payout_weekday !== before.payout_weekday) await startWithNextPayoutDay(payout_weekday);
    const after = await updatePaymentSettings(parsed.data);
    const changed = (Object.keys(LABELS) as (keyof typeof LABELS)[]).filter((key) => before[key] !== after[key]);
    if (changed.length > 0) {
      await logAdminAction({
        adminId: req.userId!,
        targetType: "settings",
        targetId: null,
        action: "payments.settings",
        summary: `Changed ${changed
          .map((key) => `${LABELS[key]}${typeof after[key] === "boolean" ? (after[key] ? " (on)" : " (off)") : ""}`)
          .join(", ")}`,
        details: Object.fromEntries(changed.map((key) => [key, { from: before[key], to: after[key] }])),
      });
    }
    res.json(withNextPayouts(after));
  } catch (err) {
    if (err instanceof PaymentSettingsError) return res.status(err.status).json({ error: err.message });
    console.error("[payments] settings not saved:", err);
    res.status(500).json({ error: "Could not save the payment settings" });
  }
});
