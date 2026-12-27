import { Response, Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, requireAuth } from "../dependencies/auth.middleware";
import { OrderError } from "../services/order.service";
import { RouteConfirmationError } from "../services/route_confirmation.service";
import { RouteCostError } from "../services/routeCost.service";
import {
  InboxError,
  declinePriceRequest,
  getDriverSegmentView,
  getOrderDriverActivity,
  listDriverInbox,
  markMessageRead,
  requestSegmentChange,
  respondToChange,
  respondToExtension,
  sweepDriverRequests,
} from "../services/driverInbox.service";

/** Driver "Response" inbox and the seller's answers to driver changes. */
export const driverInboxRouter = Router();
driverInboxRouter.use(requireAuth);

function fail(res: Response, err: unknown) {
  if (
    err instanceof InboxError ||
    err instanceof OrderError ||
    err instanceof RouteConfirmationError ||
    err instanceof RouteCostError
  ) {
    return res.status(err.status).json({ error: err.message });
  }
  const message = err instanceof Error ? err.message : "Inbox request failed";
  console.error("[driver-inbox]", err);
  return res.status(500).json({ error: message });
}

function invalid(res: Response, error: z.ZodError) {
  return res.status(400).json({ error: "Validation failed", details: error.flatten().fieldErrors });
}

function idParam(value: string | undefined): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function driverOnly(req: AuthenticatedRequest, res: Response): number | null {
  if (req.userRole !== "driver") {
    res.status(403).json({ error: "Only drivers have a Response inbox" });
    return null;
  }
  return req.userId!;
}

function ctx(req: AuthenticatedRequest) {
  return { userId: req.userId!, role: req.userRole ?? "sender" };
}

driverInboxRouter.get("/", async (req: AuthenticatedRequest, res: Response) => {
  const driverId = driverOnly(req, res);
  if (driverId == null) return;
  try {
    res.json(await listDriverInbox(driverId));
  } catch (err) {
    fail(res, err);
  }
});

driverInboxRouter.get("/segments/:segmentId", async (req: AuthenticatedRequest, res: Response) => {
  const driverId = driverOnly(req, res);
  if (driverId == null) return;
  const segmentId = idParam(req.params.segmentId);
  if (!segmentId) return res.status(400).json({ error: "Invalid segment id" });
  try {
    res.json(await getDriverSegmentView(segmentId, driverId));
  } catch (err) {
    fail(res, err);
  }
});

const declineSchema = z.object({ reason: z.string().trim().max(500).optional().default("") });

driverInboxRouter.post("/price/:segmentId/decline", async (req: AuthenticatedRequest, res: Response) => {
  const driverId = driverOnly(req, res);
  if (driverId == null) return;
  const segmentId = idParam(req.params.segmentId);
  if (!segmentId) return res.status(400).json({ error: "Invalid segment id" });
  const parsed = declineSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    await declinePriceRequest(segmentId, driverId, parsed.data.reason);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

const changeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fee"), value: z.coerce.number().positive().max(1_000_000), note: z.string().trim().max(500).optional() }),
  z.object({ kind: z.literal("pickup_time"), value: z.string().min(10).max(40), note: z.string().trim().max(500).optional() }),
  z.object({ kind: z.literal("pitstop"), value: z.coerce.number().int().positive(), note: z.string().trim().max(500).optional() }),
]);

driverInboxRouter.post("/segments/:segmentId/changes", async (req: AuthenticatedRequest, res: Response) => {
  const driverId = driverOnly(req, res);
  if (driverId == null) return;
  const segmentId = idParam(req.params.segmentId);
  if (!segmentId) return res.status(400).json({ error: "Invalid segment id" });
  const parsed = changeSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.status(201).json(await requestSegmentChange(segmentId, driverId, parsed.data));
  } catch (err) {
    fail(res, err);
  }
});

const extensionSchema = z.object({
  accept: z.boolean(),
  extra_fee: z.number().min(0).max(1_000_000).optional(),
  extra_minutes: z.number().int().min(0).max(24 * 60).optional(),
});

driverInboxRouter.post("/extensions/:id/respond", async (req: AuthenticatedRequest, res: Response) => {
  const driverId = driverOnly(req, res);
  if (driverId == null) return;
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid request id" });
  const parsed = extensionSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  if (parsed.data.accept && parsed.data.extra_fee == null) {
    return res.status(400).json({ error: "Enter the extra fee for leaving your zone" });
  }
  try {
    res.json(await respondToExtension(id, driverId, parsed.data));
  } catch (err) {
    fail(res, err);
  }
});

driverInboxRouter.post("/messages/:id/read", async (req: AuthenticatedRequest, res: Response) => {
  const driverId = driverOnly(req, res);
  if (driverId == null) return;
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid message id" });
  try {
    await markMessageRead(id, driverId);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

// Seller (or admin): driver answers on an order.
driverInboxRouter.get("/orders/:orderId/activity", async (req: AuthenticatedRequest, res: Response) => {
  const orderId = idParam(req.params.orderId);
  if (!orderId) return res.status(400).json({ error: "Invalid order id" });
  try {
    res.json(await getOrderDriverActivity(orderId, ctx(req)));
  } catch (err) {
    fail(res, err);
  }
});

const answerSchema = z.object({ approve: z.boolean() });

driverInboxRouter.post("/changes/:id/respond", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid change id" });
  const parsed = answerSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  const c = ctx(req);
  if (c.role !== "sender" && c.role !== "admin") return res.status(403).json({ error: "Only the seller can answer this" });
  try {
    res.json(await respondToChange(id, c, parsed.data.approve));
  } catch (err) {
    fail(res, err);
  }
});

// Admin: run the timeout and hand-off sweep now (it also runs every minute).
driverInboxRouter.post("/sweep", async (req: AuthenticatedRequest, res: Response) => {
  if (req.userRole !== "admin") return res.status(403).json({ error: "Admin only" });
  try {
    res.json(await sweepDriverRequests());
  } catch (err) {
    fail(res, err);
  }
});
