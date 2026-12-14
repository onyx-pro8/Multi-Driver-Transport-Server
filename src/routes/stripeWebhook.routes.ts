import express, { Request, Response, Router } from "express";
import { processStripeEvent, receiveStripeEvent } from "../services/stripeEvents.service";
import { StripeNotReadyError } from "../services/stripeGateway.service";

/**
 * Where Stripe sends its messages: `POST /api/stripe/webhook`. Mounted before
 * the JSON reader, because the signature covers the exact bytes Stripe sent.
 */
export const stripeWebhookRouter = Router();

stripeWebhookRouter.post("/webhook", express.raw({ type: () => true, limit: "1mb" }), async (req: Request, res: Response) => {
  let id: string | null;
  try {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    id = await receiveStripeEvent(body, req.header("stripe-signature") ?? "");
  } catch (err) {
    if (err instanceof StripeNotReadyError) return res.status(503).json({ error: err.message });
    const badSignature = (err as { type?: string })?.type === "StripeSignatureVerificationError" || !(err as { code?: string })?.code;
    if (badSignature) return res.status(400).json({ error: "This message is not signed by Stripe" });
    console.error("[stripe] message not saved:", err);
    return res.status(500).json({ error: "The message could not be saved. Send it again." });
  }
  res.json({ received: true });
  if (id) void processStripeEvent(id).catch((err) => console.error("[stripe] message not handled:", err));
});
