import { pool } from "../database";
import { PAYMENT_CURRENCY } from "../models/payments.model";
import { logAdminAction } from "./adminAudit.service";
import { inTransaction } from "./ledger.service";
import { getPaymentSettings, updatePaymentSettings } from "./paymentSettings.service";

/**
 * The currency of prices. MDTMS began with US dollars on every listing and
 * driver zone, while cards are charged in Canadian dollars only. The System
 * Admin switches once: prices keep their number and become Canadian dollars,
 * and new listings and zones start in Canadian dollars.
 */

const STARTED_WITH = "USD";

export interface CurrencyOverview {
  default_currency: string;
  /** Listings and driver zones by currency, the most used first. */
  in_use: { currency: string; listings: number; zones: number }[];
  /** How many prices the switch would change. */
  to_switch: { listings: number; zones: number };
}

export async function currencyOverview(): Promise<CurrencyOverview> {
  const result = await pool.query(
    `SELECT currency, COUNT(*) FILTER (WHERE what = 'listing')::int AS listings, COUNT(*) FILTER (WHERE what = 'zone')::int AS zones
     FROM (SELECT currency, 'listing' AS what FROM products WHERE removed_at IS NULL
           UNION ALL SELECT currency, 'zone' FROM driver_zones) prices
     GROUP BY currency ORDER BY COUNT(*) DESC, currency`
  );
  const in_use = result.rows.map((r) => ({ currency: String(r.currency), listings: Number(r.listings), zones: Number(r.zones) }));
  const old = in_use.find((c) => c.currency === STARTED_WITH);
  return {
    default_currency: (await getPaymentSettings({ fresh: true })).default_currency,
    in_use,
    to_switch: { listings: old?.listings ?? 0, zones: old?.zones ?? 0 },
  };
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** Orders that were already placed keep their currency. */
export async function switchToCanadianDollars(adminId: number): Promise<CurrencyOverview> {
  await updatePaymentSettings({ default_currency: PAYMENT_CURRENCY });
  await inTransaction(async (client) => {
    const change = (table: string) => client.query(`UPDATE ${table} SET currency = $1 WHERE currency = $2`, [PAYMENT_CURRENCY, STARTED_WITH]);
    const listings = (await change("products")).rowCount ?? 0;
    const zones = (await change("driver_zones")).rowCount ?? 0;
    await logAdminAction(
      {
        adminId, targetType: "settings", targetId: null, action: "payments.currency",
        summary: `Switched prices from ${STARTED_WITH} to ${PAYMENT_CURRENCY}: ${count(listings, "listing")} and ${count(zones, "driver zone")}, numbers unchanged`,
        details: { listings, zones },
      },
      client
    );
  });
  return currencyOverview();
}
