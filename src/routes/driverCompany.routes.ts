import { Response, Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, requireAuth } from "../dependencies/auth.middleware";
import {
  DriverCompanyError,
  endMembership,
  inviteDriver,
  listCompanyJobs,
  listCompanyMembers,
  listMemberZones,
  listMyCompanies,
  respondToInvitation,
} from "../services/driverCompany.service";

/** Company accounts and their drivers. */
export const driverCompanyRouter = Router();
driverCompanyRouter.use(requireAuth);

function fail(res: Response, err: unknown) {
  if (err instanceof DriverCompanyError) return res.status(err.status).json({ error: err.message });
  console.error("[driver-company]", err);
  return res.status(500).json({ error: err instanceof Error ? err.message : "Request failed" });
}

function idParam(value: string): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// --- Company side -----------------------------------------------------------

driverCompanyRouter.get("/members", async (req: AuthenticatedRequest, res: Response) => {
  try {
    res.json({ items: await listCompanyMembers(req.userId!) });
  } catch (err) {
    fail(res, err);
  }
});

const inviteSchema = z.object({ email: z.string().trim().email("Enter a valid email") });

driverCompanyRouter.post("/members", async (req: AuthenticatedRequest, res: Response) => {
  const parsed = inviteSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: "Validation failed", details: parsed.error.flatten().fieldErrors });
  }
  try {
    res.status(201).json({ items: await inviteDriver(req.userId!, parsed.data.email) });
  } catch (err) {
    fail(res, err);
  }
});

driverCompanyRouter.delete("/members/:driverId", async (req: AuthenticatedRequest, res: Response) => {
  const driverId = idParam(req.params.driverId);
  if (!driverId) return res.status(400).json({ error: "Invalid driver id" });
  try {
    await endMembership(req.userId!, driverId);
    res.status(204).end();
  } catch (err) {
    fail(res, err);
  }
});

driverCompanyRouter.get("/members/:driverId/zones", async (req: AuthenticatedRequest, res: Response) => {
  const driverId = idParam(req.params.driverId);
  if (!driverId) return res.status(400).json({ error: "Invalid driver id" });
  try {
    res.json({ items: await listMemberZones(req.userId!, driverId) });
  } catch (err) {
    fail(res, err);
  }
});

driverCompanyRouter.get("/jobs", async (req: AuthenticatedRequest, res: Response) => {
  try {
    res.json({ items: await listCompanyJobs(req.userId!) });
  } catch (err) {
    fail(res, err);
  }
});

// --- Driver side ------------------------------------------------------------

driverCompanyRouter.get("/mine", async (req: AuthenticatedRequest, res: Response) => {
  try {
    res.json({ items: await listMyCompanies(req.userId!) });
  } catch (err) {
    fail(res, err);
  }
});

const respondSchema = z.object({ accept: z.boolean() });

driverCompanyRouter.post("/mine/:companyId/respond", async (req: AuthenticatedRequest, res: Response) => {
  const companyId = idParam(req.params.companyId);
  if (!companyId) return res.status(400).json({ error: "Invalid company id" });
  const parsed = respondSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Say whether you accept" });
  try {
    res.json({ items: await respondToInvitation(req.userId!, companyId, parsed.data.accept) });
  } catch (err) {
    fail(res, err);
  }
});

driverCompanyRouter.delete("/mine/:companyId", async (req: AuthenticatedRequest, res: Response) => {
  const companyId = idParam(req.params.companyId);
  if (!companyId) return res.status(400).json({ error: "Invalid company id" });
  try {
    await endMembership(companyId, req.userId!);
    res.status(204).end();
  } catch (err) {
    fail(res, err);
  }
});
