import { Response, Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, requireAdmin, requireAuth } from "../dependencies/auth.middleware";
import { TIME_SLOTS } from "../models/mdtms.model";
import { USER_ROLES } from "../models/userRole.model";
import { listAuditEntries } from "../services/adminAudit.service";
import {
  ADMIN_ORDER_VIEWS,
  deleteOrderAsAdmin,
  getAdminUserDetail,
  listOrdersForAdmin,
  listUsersForAdmin,
  orderAdminLog,
  restoreOrderAsAdmin,
  setUserActive,
  updateOrderAsAdmin,
} from "../services/admin.service";
import { reviewDriver } from "../services/driverApproval.service";

/** System Admin: accounts, orders and the change log. */
export const adminRouter = Router();
adminRouter.use(requireAuth, requireAdmin);

function fail(res: Response, err: unknown, fallback: string) {
  const status =
    err && typeof err === "object" && "status" in err ? Number((err as { status: unknown }).status) : NaN;
  if (Number.isInteger(status) && status >= 400 && status < 600) {
    return res.status(status).json({ error: err instanceof Error ? err.message : fallback });
  }
  console.error("[admin]", err);
  return res.status(500).json({ error: err instanceof Error ? err.message : fallback });
}

function idParam(value: string): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function invalid(res: Response, error: z.ZodError) {
  return res.status(400).json({ error: "Validation failed", details: error.flatten().fieldErrors });
}

const page = z.coerce.number().int().min(1).max(10_000).optional();
const pageSize = z.coerce.number().int().min(1).max(100).optional();

const usersQuery = z.object({
  q: z.string().max(120).optional(),
  role: z.enum(USER_ROLES).optional(),
  status: z.enum(["active", "suspended", "waiting"]).optional(),
  page,
  page_size: pageSize,
});

adminRouter.get("/users", async (req: AuthenticatedRequest, res: Response) => {
  const parsed = usersQuery.safeParse(req.query);
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    const { q, role, status, page: p, page_size } = parsed.data;
    res.json(await listUsersForAdmin({ q, role, status, page: p, pageSize: page_size }));
  } catch (err) {
    fail(res, err, "Could not load accounts");
  }
});

adminRouter.get("/users/:id", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid account id" });
  try {
    res.json(await getAdminUserDetail(id));
  } catch (err) {
    fail(res, err, "Could not load the account");
  }
});

adminRouter.post("/users/:id/suspend", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid account id" });
  const parsed = z.object({ reason: z.string().max(500) }).safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await setUserActive(id, req.userId!, false, parsed.data.reason));
  } catch (err) {
    fail(res, err, "Could not suspend the account");
  }
});

adminRouter.post("/users/:id/reactivate", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid account id" });
  try {
    res.json(await setUserActive(id, req.userId!, true));
  } catch (err) {
    fail(res, err, "Could not reactivate the account");
  }
});

/** Approve a new driver, or say why they are not approved. */
adminRouter.post("/users/:id/driver-approval", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid account id" });
  const parsed = z
    .object({ action: z.enum(["approve", "reject"]), note: z.string().max(500).optional() })
    .safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    await reviewDriver(id, req.userId!, parsed.data.action, parsed.data.note);
    res.json(await getAdminUserDetail(id));
  } catch (err) {
    fail(res, err, "Could not save the decision");
  }
});

const ordersQuery = z.object({
  q: z.string().max(120).optional(),
  view: z.enum(ADMIN_ORDER_VIEWS).optional(),
  page,
  page_size: pageSize,
});

adminRouter.get("/orders", async (req: AuthenticatedRequest, res: Response) => {
  const parsed = ordersQuery.safeParse(req.query);
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    const { q, view, page: p, page_size } = parsed.data;
    res.json(await listOrdersForAdmin({ q, view, page: p, pageSize: page_size }));
  } catch (err) {
    fail(res, err, "Could not load orders");
  }
});

const orderPatch = z
  .object({
    delivery_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").optional(),
    delivery_slot: z.enum(TIME_SLOTS).optional(),
    quantity: z.number().positive().max(100_000).optional(),
    receiver_phone: z.string().max(40).optional(),
    notes: z.string().max(2000).optional(),
    reason: z.string().max(500).optional(),
  })
  .strict();

adminRouter.patch("/orders/:id", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  const parsed = orderPatch.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await updateOrderAsAdmin(id, req.userId!, parsed.data));
  } catch (err) {
    fail(res, err, "Could not change the order");
  }
});

adminRouter.post("/orders/:id/delete", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  const parsed = z.object({ reason: z.string().max(500) }).safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await deleteOrderAsAdmin(id, req.userId!, parsed.data.reason));
  } catch (err) {
    fail(res, err, "Could not delete the order");
  }
});

adminRouter.post("/orders/:id/restore", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  try {
    res.json(await restoreOrderAsAdmin(id, req.userId!));
  } catch (err) {
    fail(res, err, "Could not restore the order");
  }
});

adminRouter.get("/orders/:id/log", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  try {
    res.json(await orderAdminLog(id));
  } catch (err) {
    fail(res, err, "Could not load the order log");
  }
});

adminRouter.get("/log", async (req: AuthenticatedRequest, res: Response) => {
  const parsed = z
    .object({ type: z.enum(["order", "user", "settings"]).optional(), limit: z.coerce.number().int().min(1).max(200).optional() })
    .safeParse(req.query);
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await listAuditEntries({ targetType: parsed.data.type, limit: parsed.data.limit ?? 50 }));
  } catch (err) {
    fail(res, err, "Could not load the change log");
  }
});
