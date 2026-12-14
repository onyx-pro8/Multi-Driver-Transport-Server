import { pool } from "../database";
import { getSzpConfig } from "./szpAuth.service";

/**
 * Tell one person something in their Safe Zone Patrol app, as a PRIVATE
 * message from MDTMS with a button that opens the page: "View order", unless
 * `link_label` says otherwise.
 *
 * Only accounts that signed in with SZP once are linked; the others get the
 * website notification alone. This never throws, so callers need not wait for
 * it: an order goes through even when SZP is down.
 */
export interface SzpNotice {
  user_id: number;
  title: string;
  body: string;
  /** Page on the MDTMS website, such as `/orders/12`. */
  path: string;
  /** What the button says, up to 40 letters. */
  link_label?: string;
}

export async function sendSzpNotice(notice: SzpNotice): Promise<boolean> {
  try {
    const config = getSzpConfig();
    if (!config) return false;
    const user = await pool.query(`SELECT szp_subject_id FROM users WHERE id = $1`, [notice.user_id]);
    const subjectId = user.rows[0]?.szp_subject_id ? String(user.rows[0].szp_subject_id) : "";
    if (!subjectId) return false;

    const siteUrl = config.redirectUri.replace(/\/auth\/szp\/callback$/, "");
    const response = await fetch(`${config.apiUrl}/mdtms/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        subject_id: subjectId,
        text: `${notice.title}\n${notice.body}`.slice(0, 2000),
        link_url: `${siteUrl}${notice.path}`,
        link_label: notice.link_label ?? "View order",
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const result = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      console.error(`[szp] notice to user ${notice.user_id} refused (${response.status}):`, result.message ?? result.detail ?? "");
      return false;
    }
    if (!result.delivered) {
      console.warn(`[szp] notice to user ${notice.user_id} not delivered:`, result.reason ?? "");
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[szp] notice to user ${notice.user_id} failed:`, err instanceof Error ? err.message : err);
    return false;
  }
}
