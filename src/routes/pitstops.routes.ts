import { Response, Router } from "express";
import { z } from "zod";
import {
  AuthenticatedRequest,
  requireAdmin,
  requireAuth,
} from "../dependencies/auth.middleware";
import { TEMPERATURES, TIME_SLOTS } from "../models/mdtms.model";
import {
  PitStopError,
  STORAGE_STATUSES,
  adminListStorages,
  adminReviewStorage,
  adminUpdateStorageRates,
  createStorage,
  deleteStorage,
  getStorageForViewer,
  listMyStorages,
  providerStorageSummary,
  searchApprovedStorages,
  submitStorage,
  updateStorage,
} from "../services/pitstop.service";
import { refreshPitstopAssignments } from "../services/zoneCapability.service";

/** Driver zones on "auto" follow approvals; run after the response is sent. */
function refreshZonesLater(storageId: number) {
  refreshPitstopAssignments(storageId).catch((err) =>
    console.error("[pitstops] zone Pit-Stop refresh failed:", err)
  );
}

export const pitstopsRouter = Router();
pitstopsRouter.use(requireAuth);

const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .nullable()
  .optional();
const positive = z.number().positive().max(100_000).nullable().optional();

const storageSchema = z.object({
  name: z.string().trim().max(120).optional(),
  company_name: z.string().trim().max(120).optional(),
  address: z.string().trim().max(300).optional(),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lng: z.number().min(-180).max(180).nullable().optional(),
  length_in: positive,
  width_in: positive,
  depth_in: positive,
  max_weight_lbs: positive,
  quantity: z.number().int().min(0).max(10_000).optional(),
  temperature: z.enum(TEMPERATURES).optional(),
  available_from: dateString,
  available_until: dateString,
  time_slots: z.array(z.enum(TIME_SLOTS)).max(4).optional(),
  user_rate_per_hour: z.number().min(0).max(10_000).nullable().optional(),
});

function fail(res: Response, err: unknown) {
  if (err instanceof PitStopError) return res.status(err.status).json({ error: err.message });
  const message = err instanceof Error ? err.message : "Storage request failed";
  console.error("[pitstops]", err);
  return res.status(500).json({ error: message });
}

function invalid(res: Response, error: z.ZodError) {
  return res.status(400).json({ error: "Validation failed", details: error.flatten().fieldErrors });
}

function idParam(req: AuthenticatedRequest): number | null {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// ---------------------------------------------------------------------------
// Provider: my storage boxes
// ---------------------------------------------------------------------------

pitstopsRouter.get("/mine", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const [items, summary] = await Promise.all([
      listMyStorages(req.userId!),
      providerStorageSummary(req.userId!),
    ]);
    res.json({ items, summary });
  } catch (err) {
    fail(res, err);
  }
});

pitstopsRouter.post("/", async (req: AuthenticatedRequest, res: Response) => {
  const parsed = storageSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.status(201).json(await createStorage(req.userId!, parsed.data));
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Find approved storage (Find Pit-Stop)
// ---------------------------------------------------------------------------

const searchSchema = z.object({
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
  radius_km: z.coerce.number().positive().max(20_000).optional(),
  temperature: z.enum(TEMPERATURES).optional(),
  min_weight_lbs: z.coerce.number().positive().optional(),
  open_now: z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((value) => value === "true" || value === "1"),
  slot: z.enum(TIME_SLOTS).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

pitstopsRouter.get("/search", async (req: AuthenticatedRequest, res: Response) => {
  const parsed = searchSchema.safeParse(req.query ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json({ items: await searchApprovedStorages(parsed.data) });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

const adminListSchema = z.object({
  status: z.enum(STORAGE_STATUSES).optional(),
  owner_user_id: z.coerce.number().int().positive().optional(),
  q: z.string().max(120).optional(),
});

pitstopsRouter.get("/admin/all", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = adminListSchema.safeParse(req.query ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json({ items: await adminListStorages(parsed.data) });
  } catch (err) {
    fail(res, err);
  }
});

const ratesSchema = z.object({
  system_rate_per_hour: z.number().min(0).max(10_000).nullable().optional(),
  use_system_rate: z.boolean().optional(),
});

pitstopsRouter.patch("/admin/:id/rates", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req);
  if (!id) return res.status(400).json({ error: "Invalid storage id" });
  const parsed = ratesSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await adminUpdateStorageRates(id, parsed.data));
  } catch (err) {
    fail(res, err);
  }
});

const reviewSchema = z.object({
  action: z.enum(["approve", "reject", "suspend", "reinstate"]),
  note: z.string().trim().max(500).optional(),
});

pitstopsRouter.post("/admin/:id/review", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req);
  if (!id) return res.status(400).json({ error: "Invalid storage id" });
  const parsed = reviewSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await adminReviewStorage(id, req.userId!, parsed.data.action, parsed.data.note));
    refreshZonesLater(id);
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// One storage box
// ---------------------------------------------------------------------------

pitstopsRouter.get("/:id", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req);
  if (!id) return res.status(400).json({ error: "Invalid storage id" });
  try {
    res.json(await getStorageForViewer(id, { userId: req.userId!, role: req.userRole! }));
  } catch (err) {
    fail(res, err);
  }
});

pitstopsRouter.put("/:id", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req);
  if (!id) return res.status(400).json({ error: "Invalid storage id" });
  const parsed = storageSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await updateStorage(id, req.userId!, parsed.data));
    refreshZonesLater(id);
  } catch (err) {
    fail(res, err);
  }
});

pitstopsRouter.post("/:id/submit", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req);
  if (!id) return res.status(400).json({ error: "Invalid storage id" });
  try {
    res.json(await submitStorage(id, req.userId!));
  } catch (err) {
    fail(res, err);
  }
});

pitstopsRouter.delete("/:id", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req);
  if (!id) return res.status(400).json({ error: "Invalid storage id" });
  try {
    await deleteStorage(id, req.userId!);
    res.status(204).end();
    refreshZonesLater(id);
  } catch (err) {
    fail(res, err);
  }
});
