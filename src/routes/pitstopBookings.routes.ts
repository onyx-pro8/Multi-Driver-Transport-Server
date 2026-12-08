import { Response, Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, requireAuth } from "../dependencies/auth.middleware";
import {
  BookingError,
  BookingStatus,
  checkIn,
  dropOff,
  getBooking,
  listAllBookings,
  listOrderBookings,
  listProviderBookings,
  release,
  reportProblem,
  resendCode,
  resolveProblem,
} from "../services/pitstopBooking.service";

/** Pit-Stop hand-over: drop-off, check-in, release with a one-time code, and problems. */
export const pitstopBookingsRouter = Router();
pitstopBookingsRouter.use(requireAuth);

function fail(res: Response, err: unknown) {
  if (err instanceof BookingError) return res.status(err.status).json({ error: err.message });
  console.error("[pitstop-bookings]", err);
  return res.status(500).json({ error: err instanceof Error ? err.message : "Pit-Stop request failed" });
}

function invalid(res: Response, error: z.ZodError) {
  return res.status(400).json({ error: "Validation failed", details: error.flatten().fieldErrors });
}

function idParam(value: string | undefined): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function ctx(req: AuthenticatedRequest) {
  return { userId: req.userId!, role: req.userRole ?? "sender" };
}

const condition = z.enum(["good", "damaged"]);
const STATUSES: BookingStatus[] = ["reserved", "dropped_off", "stored", "released", "not_needed", "cancelled"];

/** The provider's packages (Pit-Stop role). */
pitstopBookingsRouter.get("/mine", async (req: AuthenticatedRequest, res: Response) => {
  if (req.userRole !== "pitstop" && req.userRole !== "admin") {
    return res.status(403).json({ error: "Only Pit-Stop providers have packages" });
  }
  try {
    res.json(await listProviderBookings(req.userId!, req.query.scope === "all" ? "all" : "active"));
  } catch (err) {
    fail(res, err);
  }
});

/** Every booking, for the System Admin. */
pitstopBookingsRouter.get("/", async (req: AuthenticatedRequest, res: Response) => {
  if (req.userRole !== "admin") return res.status(403).json({ error: "Admins only" });
  const status = STATUSES.find((s) => s === req.query.status);
  try {
    res.json(await listAllBookings(status));
  } catch (err) {
    fail(res, err);
  }
});

pitstopBookingsRouter.get("/order/:orderId", async (req: AuthenticatedRequest, res: Response) => {
  const orderId = idParam(req.params.orderId);
  if (!orderId) return res.status(400).json({ error: "Invalid order id" });
  try {
    res.json(await listOrderBookings(orderId, ctx(req)));
  } catch (err) {
    fail(res, err);
  }
});

pitstopBookingsRouter.get("/:id", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid booking id" });
  try {
    res.json(await getBooking(id, ctx(req)));
  } catch (err) {
    fail(res, err);
  }
});

const dropOffSchema = z.object({ condition, note: z.string().max(500).optional() });

pitstopBookingsRouter.post("/:id/drop-off", async (req: AuthenticatedRequest, res: Response) => {
  if (req.userRole !== "driver") return res.status(403).json({ error: "Only drivers drop packages off" });
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid booking id" });
  const parsed = dropOffSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await dropOff(id, req.userId!, parsed.data));
  } catch (err) {
    fail(res, err);
  }
});

const checkInSchema = z.object({
  package_number: z.string().trim().min(1, "Enter the package number").max(40),
  condition,
  compartment: z.string().max(40).optional(),
  temperature_ok: z.boolean().optional(),
});

pitstopBookingsRouter.post("/:id/check-in", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid booking id" });
  const parsed = checkInSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await checkIn(id, ctx(req), parsed.data));
  } catch (err) {
    fail(res, err);
  }
});

const releaseSchema = z.object({ code: z.string().trim().regex(/^\d{6}$/, "The code has 6 digits") });

pitstopBookingsRouter.post("/:id/release", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid booking id" });
  const parsed = releaseSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await release(id, ctx(req), parsed.data.code));
  } catch (err) {
    fail(res, err);
  }
});

pitstopBookingsRouter.post("/:id/new-code", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid booking id" });
  try {
    res.json(await resendCode(id, ctx(req)));
  } catch (err) {
    fail(res, err);
  }
});

const problemSchema = z.object({
  kind: z.enum(["capacity", "temperature", "damaged", "late", "other"]),
  note: z.string().max(500).optional(),
});

pitstopBookingsRouter.post("/:id/problem", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid booking id" });
  const parsed = problemSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await reportProblem(id, ctx(req), parsed.data));
  } catch (err) {
    fail(res, err);
  }
});

pitstopBookingsRouter.post("/:id/resolve", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid booking id" });
  const parsed = z.object({ note: z.string().max(500).optional() }).safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await resolveProblem(id, ctx(req), parsed.data.note));
  } catch (err) {
    fail(res, err);
  }
});
