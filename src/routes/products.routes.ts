import { Request, Response, Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, requireAdmin, requireAuth } from "../dependencies/auth.middleware";
import {
  DELIVERY_OPTIONS,
  PAYMENT_TYPES,
  PRODUCT_CATEGORIES,
  PRODUCT_STATUSES,
  PRODUCT_UNITS,
  TEMPERATURES,
  TIME_SLOTS,
} from "../models/mdtms.model";
import {
  ProductError,
  addProductImage,
  adminListProducts,
  broadcastProduct,
  countProducts,
  createProduct,
  getProductForViewer,
  getProductImage,
  getProductPreview,
  listMyProducts,
  removeProduct,
  removeProductImage,
  setCoverImage,
  setProductStatus,
  updateProduct,
  type Viewer,
} from "../services/product.service";

/** Seller listings (Draft: Seller "Post Item"). */
export const productsRouter = Router();

function fail(res: Response, err: unknown) {
  if (err instanceof ProductError) {
    return res.status(err.status).json({ error: err.message, ...(err.details ? { details: err.details } : {}) });
  }
  console.error("[products]", err);
  return res.status(500).json({ error: err instanceof Error ? err.message : "Listing request failed" });
}

function invalid(res: Response, error: z.ZodError) {
  return res.status(400).json({ error: "Validation failed", details: error.flatten().fieldErrors });
}

function positiveId(value: string): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function viewerOf(req: AuthenticatedRequest): Viewer {
  return { userId: req.userId!, isAdmin: req.userRole === "admin" };
}

/** This API's public address, so SZP apps can load listing photos. */
function apiBaseUrl(req: Request): string {
  const configured = (process.env.MDTMS_API_PUBLIC_URL || "").trim();
  if (configured) return configured;
  const proto = String(req.headers["x-forwarded-proto"] ?? req.protocol).split(",")[0].trim() || "http";
  return `${proto}://${req.get("host")}`;
}

// --- Public: photos and the signed-out product preview ----------------------

productsRouter.get("/:id/images/:imageId", async (req: Request, res: Response) => {
  const id = positiveId(req.params.id);
  const imageId = positiveId(req.params.imageId);
  if (!id || !imageId) return res.status(404).end();
  try {
    const image = await getProductImage(id, imageId);
    if (!image) return res.status(404).end();
    res.setHeader("Content-Type", image.mime);
    res.setHeader("Cache-Control", "public, max-age=86400, immutable");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.send(image.data);
  } catch (err) {
    fail(res, err);
  }
});

productsRouter.get("/:id/preview", async (req: Request, res: Response) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(404).json({ error: "Listing not found" });
  try {
    res.json(await getProductPreview(id));
  } catch (err) {
    fail(res, err);
  }
});

productsRouter.use(requireAuth);

// --- Seller -----------------------------------------------------------------

const optionalPositive = z.number().positive().max(100_000).nullable().optional();

const productSchema = z.object({
  name: z.string().trim().max(120).optional(),
  description: z.string().trim().max(2000).optional(),
  category: z.enum(PRODUCT_CATEGORIES).optional(),
  temperature: z.enum(TEMPERATURES).optional(),
  unit: z.enum(PRODUCT_UNITS).optional(),
  price: z.number().min(0).max(1_000_000).nullable().optional(),
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/, "Use a 3-letter currency code").optional(),
  stock_qty: z.number().min(0).max(1_000_000).optional(),
  min_qty: z.number().positive().max(1_000_000).optional(),
  harvest_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").nullable().optional(),
  harvest_slot: z.enum(TIME_SLOTS).optional(),
  time_slots: z.array(z.enum(TIME_SLOTS)).min(1, "Choose at least one time slot").max(TIME_SLOTS.length).optional(),
  pickup_address: z.string().trim().max(300).optional(),
  pickup_lat: z.number().min(-90).max(90).nullable().optional(),
  pickup_lng: z.number().min(-180).max(180).nullable().optional(),
  delivery_options: z.array(z.enum(DELIVERY_OPTIONS)).max(DELIVERY_OPTIONS.length).optional(),
  payment_methods: z.array(z.enum(PAYMENT_TYPES)).max(PAYMENT_TYPES.length).optional(),
  unit_length_in: optionalPositive,
  unit_width_in: optionalPositive,
  unit_height_in: optionalPositive,
  unit_weight_lbs: optionalPositive,
  box_length_in: optionalPositive,
  box_width_in: optionalPositive,
  box_height_in: optionalPositive,
  box_capacity: optionalPositive,
});

productsRouter.get("/mine", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const items = await listMyProducts(req.userId!);
    res.json({ items, counts: countProducts(items) });
  } catch (err) {
    fail(res, err);
  }
});

productsRouter.post("/", async (req: AuthenticatedRequest, res: Response) => {
  const parsed = productSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.status(201).json(await createProduct(req.userId!, parsed.data));
  } catch (err) {
    fail(res, err);
  }
});

// --- Admin (before /:id so "admin" is not read as an id) ---------------------

productsRouter.get("/admin/all", requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
  const status = String(req.query.status ?? "");
  const sellerId = positiveId(String(req.query.seller_id ?? ""));
  try {
    const items = await adminListProducts({
      search: typeof req.query.search === "string" ? req.query.search : undefined,
      status: (PRODUCT_STATUSES as readonly string[]).includes(status)
        ? (status as (typeof PRODUCT_STATUSES)[number])
        : undefined,
      seller_id: sellerId ?? undefined,
      include_removed: req.query.include_removed === "true",
    });
    res.json({ items, counts: countProducts(items) });
  } catch (err) {
    fail(res, err);
  }
});

productsRouter.get("/:id", async (req: AuthenticatedRequest, res: Response) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(404).json({ error: "Listing not found" });
  try {
    res.json(await getProductForViewer(id, viewerOf(req)));
  } catch (err) {
    fail(res, err);
  }
});

productsRouter.put("/:id", async (req: AuthenticatedRequest, res: Response) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(404).json({ error: "Listing not found" });
  const parsed = productSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await updateProduct(id, viewerOf(req), parsed.data));
  } catch (err) {
    fail(res, err);
  }
});

const statusSchema = z.object({ action: z.enum(["publish", "pause"]) });

productsRouter.post("/:id/status", async (req: AuthenticatedRequest, res: Response) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(404).json({ error: "Listing not found" });
  const parsed = statusSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.json(await setProductStatus(id, viewerOf(req), parsed.data.action));
  } catch (err) {
    fail(res, err);
  }
});

productsRouter.delete("/:id", async (req: AuthenticatedRequest, res: Response) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(404).json({ error: "Listing not found" });
  try {
    res.json(await removeProduct(id, viewerOf(req)));
  } catch (err) {
    fail(res, err);
  }
});

const imageSchema = z.object({ data_url: z.string().min(20).max(2_200_000) });

productsRouter.post("/:id/images", async (req: AuthenticatedRequest, res: Response) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(404).json({ error: "Listing not found" });
  const parsed = imageSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  try {
    res.status(201).json(await addProductImage(id, viewerOf(req), parsed.data.data_url));
  } catch (err) {
    fail(res, err);
  }
});

productsRouter.delete("/:id/images/:imageId", async (req: AuthenticatedRequest, res: Response) => {
  const id = positiveId(req.params.id);
  const imageId = positiveId(req.params.imageId);
  if (!id || !imageId) return res.status(404).json({ error: "Photo not found" });
  try {
    res.json(await removeProductImage(id, viewerOf(req), imageId));
  } catch (err) {
    fail(res, err);
  }
});

productsRouter.post("/:id/images/:imageId/cover", async (req: AuthenticatedRequest, res: Response) => {
  const id = positiveId(req.params.id);
  const imageId = positiveId(req.params.imageId);
  if (!id || !imageId) return res.status(404).json({ error: "Photo not found" });
  try {
    res.json(await setCoverImage(id, viewerOf(req), imageId));
  } catch (err) {
    fail(res, err);
  }
});

productsRouter.post("/:id/broadcast", async (req: AuthenticatedRequest, res: Response) => {
  const id = positiveId(req.params.id);
  if (!id) return res.status(404).json({ error: "Listing not found" });
  try {
    res.json(await broadcastProduct(id, viewerOf(req), apiBaseUrl(req)));
  } catch (err) {
    fail(res, err);
  }
});
