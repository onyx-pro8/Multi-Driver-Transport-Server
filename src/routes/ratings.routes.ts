import { Response, Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, requireAuth } from "../dependencies/auth.middleware";
import {
  RATING_TARGET_TYPES,
  RatingError,
  getOrderRatings,
  rateOrder,
  ratingsReceived,
} from "../services/rating.service";

/** Draft WP12: the buyer and the seller rate each driver and Pit-Stop after delivery. */
export const ratingsRouter = Router();
ratingsRouter.use(requireAuth);

function fail(res: Response, err: unknown) {
  if (err instanceof RatingError) return res.status(err.status).json({ error: err.message });
  console.error("[ratings]", err);
  return res.status(500).json({ error: "Rating request failed" });
}

function idParam(value: string | undefined): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function ctx(req: AuthenticatedRequest) {
  return { userId: req.userId!, role: req.userRole ?? "sender" };
}

/** What the signed-in driver or Pit-Stop provider was given. */
ratingsRouter.get("/me", async (req: AuthenticatedRequest, res: Response) => {
  try {
    res.json(await ratingsReceived(req.userId!));
  } catch (err) {
    fail(res, err);
  }
});

ratingsRouter.get("/orders/:id", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  try {
    res.json(await getOrderRatings(id, ctx(req)));
  } catch (err) {
    fail(res, err);
  }
});

const rateSchema = z
  .object({
    target_type: z.enum(RATING_TARGET_TYPES),
    target_id: z.number().int().positive(),
    score: z.number().int().min(1).max(5),
    comment: z.string().max(500).nullable().optional(),
  })
  .strict();

ratingsRouter.put("/orders/:id", async (req: AuthenticatedRequest, res: Response) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid order id" });
  const parsed = rateSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    const fields = parsed.error.flatten().fieldErrors;
    const message = fields.score
      ? "Choose 1 to 5 stars"
      : fields.comment
        ? "Keep the comment under 500 characters"
        : "Choose who you are rating";
    return res.status(400).json({ error: message, details: fields });
  }
  try {
    res.json(await rateOrder(id, ctx(req), parsed.data));
  } catch (err) {
    fail(res, err);
  }
});
