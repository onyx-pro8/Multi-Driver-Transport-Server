import { sweepCardPayments } from "./cardPayment.service";
import { sweepDisputes } from "./dispute.service";
import { sweepDeductions } from "./moneyDecision.service";
import { sweepPayouts } from "./payout.service";
import { recheckPayoutAccounts, sendPayoutRuleNotices } from "./payoutAccount.service";
import { sweepRefunds } from "./refund.service";
import { sweepShares } from "./shares.service";
import { sweepStripeEvents } from "./stripeEvents.service";

/** The payment work that happens on its own. Each step does nothing while payments are off. */
const steps: [string, () => Promise<unknown>][] = [
  ["messages from Stripe", () => sweepStripeEvents()],
  ["registration notices", () => sendPayoutRuleNotices()],
  ["registration checks", () => recheckPayoutAccounts()],
  ["card payments", () => sweepCardPayments()],
  ["refunds", () => sweepRefunds()],
  ["disputes", () => sweepDisputes()],
  ["money to take back", () => sweepDeductions()],
  ["shares", () => sweepShares()],
  ["payouts", () => sweepPayouts()],
];

/** One problem never stops the other steps. */
export async function sweepPayments(): Promise<void> {
  for (const [name, run] of steps) {
    try {
      await run();
    } catch (err) {
      console.error(`[payments] ${name} failed:`, err instanceof Error ? err.message : err);
    }
  }
}

let timer: NodeJS.Timeout | null = null;

/** Runs every minute in the server process. */
export function startPaymentsSweeper(intervalMs = 60_000): void {
  if (timer) return;
  let running = false;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    void sweepPayments().finally(() => {
      running = false;
    });
  }, intervalMs);
  timer.unref?.();
}
