import { Response, Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, requireAdmin, requireAuth } from "../dependencies/auth.middleware";
import { logAdminAction } from "../services/adminAudit.service";
import {
  SettingsError,
  getMdtmsSettings,
  updateMdtmsSettings,
} from "../services/mdtmsSettings.service";

const SETTING_LABELS: Record<string, string> = {
  slot_hours: "time slots",
  storage_base_rates: "system storage rates",
  response_timeout_minutes: "reply time limit",
  transfer_notice_minutes: "transfer notice",
};

/** Workflow settings: slot hours, storage base rates and reply time limits. */
export const mdtmsSettingsRouter = Router();
mdtmsSettingsRouter.use(requireAuth);

mdtmsSettingsRouter.get("/", async (_req: AuthenticatedRequest, res: Response) => {
  try {
    res.json(await getMdtmsSettings());
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Failed to load settings" });
  }
});

const clock = z.string().regex(/^\d{1,2}:\d{2}$/, "Use HH:MM");
const hours = z.object({ start: clock, end: clock });
const rate = z.number().min(0).max(10_000);

const patchSchema = z.object({
  slot_hours: z
    .object({ morning: hours.optional(), noon: hours.optional(), evening: hours.optional() })
    .optional(),
  storage_base_rates: z
    .object({ normal: rate.optional(), chilled: rate.optional(), frozen: rate.optional() })
    .optional(),
  response_timeout_minutes: z.number().int().min(1).max(7 * 24 * 60).optional(),
  transfer_notice_minutes: z.number().int().min(1).max(24 * 60).optional(),
});

mdtmsSettingsRouter.patch("/", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = patchSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: "Validation failed", details: parsed.error.flatten().fieldErrors });
  }
  try {
    const before = await getMdtmsSettings();
    const after = await updateMdtmsSettings(parsed.data);
    const changed = (Object.keys(SETTING_LABELS) as (keyof typeof before)[]).filter(
      (key) => JSON.stringify(before[key]) !== JSON.stringify(after[key])
    );
    if (changed.length > 0) {
      await logAdminAction({
        adminId: req.userId!,
        targetType: "settings",
        targetId: null,
        action: "settings.update",
        summary: `Changed ${changed.map((key) => SETTING_LABELS[key]).join(", ")}`,
        details: Object.fromEntries(changed.map((key) => [key, { from: before[key], to: after[key] }])),
      });
    }
    res.json(after);
  } catch (err) {
    if (err instanceof SettingsError) return res.status(err.status).json({ error: err.message });
    res.status(500).json({ error: err instanceof Error ? err.message : "Failed to save settings" });
  }
});
