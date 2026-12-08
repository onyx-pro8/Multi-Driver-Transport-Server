import crypto from "crypto";
import { pool } from "../database";
import { DEFAULT_PARTICIPANT_ROLE } from "../models/userRole.model";
import { AuthError, findUserByEmail, getUserById, type AuthResponse } from "./auth.service";
import { hashPassword } from "./password.service";
import { issueTokenPair } from "./token.service";
import { toPublicUser } from "../models/user.model";

/**
 * "Continue with Safe Zone Patrol" (Draft step 1).
 *
 * 1. MDTMS creates a one-time `state` and sends the browser to the SZP connect
 *    page with client_id, redirect_uri and state.
 * 2. The user signs in on SZP (if needed) and approves. SZP sends the browser
 *    back to `redirect_uri?code=...&state=...`.
 * 3. MDTMS checks the state and swaps the short-lived code for the SZP profile
 *    server-to-server, using the client secret. The SZP password never reaches
 *    MDTMS.
 */

const STATE_TTL_MINUTES = 10;

export interface SzpConfig {
  apiUrl: string;
  connectUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

function trimSlash(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export function getSzpConfig(): SzpConfig | null {
  const apiUrl = trimSlash(process.env.SZP_API_URL || "");
  const connectUrl = (process.env.SZP_CONNECT_URL || "").trim();
  const clientSecret = (process.env.SZP_CLIENT_SECRET || "").trim();
  const publicUrl = trimSlash(process.env.MDTMS_PUBLIC_URL || process.env.CORS_ORIGIN?.split(",")[0] || "");
  if (!apiUrl || !connectUrl || !clientSecret || !publicUrl) return null;
  return {
    apiUrl,
    connectUrl,
    clientId: (process.env.SZP_CLIENT_ID || "mdtms").trim(),
    clientSecret,
    redirectUri: `${publicUrl}/auth/szp/callback`,
  };
}

/** Only same-site paths may be used as the after-login destination. */
export function safeRedirectPath(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return "/dashboard";
  return raw.slice(0, 500);
}

export async function startSzpLogin(redirectAfter: unknown): Promise<{ url: string; state: string }> {
  const config = getSzpConfig();
  if (!config) {
    throw new AuthError("Safe Zone Patrol sign-in is not configured on this server", 503);
  }
  const state = crypto.randomBytes(24).toString("base64url");
  await pool.query(
    `INSERT INTO szp_login_states (state, redirect_after, expires_at)
     VALUES ($1, $2, NOW() + ($3 || ' minutes')::interval)`,
    [state, safeRedirectPath(redirectAfter), String(STATE_TTL_MINUTES)]
  );
  const url = new URL(config.connectUrl);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("state", state);
  return { url: url.toString(), state };
}

export interface SzpProfile {
  subject_id: string;
  full_name: string;
  email: string;
  phone: string;
}

function parseProfile(body: unknown): SzpProfile {
  if (!body || typeof body !== "object") throw new AuthError("Safe Zone Patrol returned no profile", 502);
  const record = body as Record<string, unknown>;
  const subject = record.subject_id ?? record.sub;
  const email = String(record.email ?? "").trim().toLowerCase();
  if (subject == null || String(subject).trim() === "" || !email) {
    throw new AuthError("Safe Zone Patrol profile is missing its account id or email", 502);
  }
  return {
    subject_id: String(subject).trim(),
    full_name: String(record.full_name ?? record.name ?? "").trim() || email.split("@")[0],
    email,
    phone: String(record.phone ?? "").trim(),
  };
}

export async function exchangeSzpCode(code: string, config: SzpConfig): Promise<SzpProfile> {
  let response: globalThis.Response;
  try {
    response = await fetch(`${config.apiUrl}/mdtms/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: config.redirectUri,
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new AuthError("Could not reach Safe Zone Patrol. Please try again.", 502);
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const record = (body ?? {}) as Record<string, unknown>;
    const message = String(record.message ?? record.detail ?? "Safe Zone Patrol rejected the sign-in");
    throw new AuthError(message, response.status === 400 || response.status === 401 ? 401 : 502);
  }
  return parseProfile(body);
}

async function consumeState(state: string): Promise<string> {
  const result = await pool.query(
    `DELETE FROM szp_login_states WHERE state = $1 RETURNING redirect_after, expires_at`,
    [state]
  );
  if (result.rowCount === 0) throw new AuthError("This sign-in link has already been used or is invalid", 400);
  const row = result.rows[0];
  if (new Date(String(row.expires_at)).getTime() < Date.now()) {
    throw new AuthError("This sign-in link has expired. Please start again.", 400);
  }
  return safeRedirectPath(row.redirect_after);
}

/** Find the MDTMS account for an SZP profile, linking or creating it as needed. */
export async function findOrCreateSzpUser(profile: SzpProfile): Promise<number> {
  const bySubject = await pool.query(`SELECT id FROM users WHERE szp_subject_id = $1`, [profile.subject_id]);
  if ((bySubject.rowCount ?? 0) > 0) return Number(bySubject.rows[0].id);

  const byEmail = await findUserByEmail(profile.email);
  if (byEmail) {
    if (byEmail.szp_subject_id && byEmail.szp_subject_id !== profile.subject_id) {
      throw new AuthError("This email is already linked to a different Safe Zone Patrol account", 409);
    }
    await pool.query(
      `UPDATE users SET szp_subject_id = $2,
              phone = CASE WHEN phone = '' THEN $3 ELSE phone END,
              updated_at = NOW()
       WHERE id = $1`,
      [byEmail.id, profile.subject_id, profile.phone]
    );
    return byEmail.id;
  }

  // The account never uses a password: SZP is its only way in.
  const unusablePassword = await hashPassword(crypto.randomBytes(32).toString("hex"));
  const created = await pool.query(
    `INSERT INTO users (full_name, company_name, email, hashed_password, role, phone, address,
                        szp_subject_id, roles_chosen)
     VALUES ($1, '', $2, $3, $4, $5, '', $6, FALSE)
     RETURNING id`,
    [profile.full_name, profile.email, unusablePassword, DEFAULT_PARTICIPANT_ROLE, profile.phone, profile.subject_id]
  );
  const id = Number(created.rows[0].id);
  await pool.query(
    `INSERT INTO user_roles (user_id, role) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [id, DEFAULT_PARTICIPANT_ROLE]
  );
  return id;
}

export interface SzpLoginResult extends AuthResponse {
  redirect_to: string;
}

export async function completeSzpLogin(code: string, state: string): Promise<SzpLoginResult> {
  const config = getSzpConfig();
  if (!config) throw new AuthError("Safe Zone Patrol sign-in is not configured on this server", 503);
  const redirectTo = await consumeState(state);
  const profile = await exchangeSzpCode(code, config);
  const userId = await findOrCreateSzpUser(profile);
  const user = await getUserById(userId);
  if (!user) throw new AuthError("Account not available", 500);
  if (!user.is_active) throw new AuthError("This account has been suspended", 403);
  const tokens = await issueTokenPair(user.id, user.email);
  return { user: toPublicUser(user), tokens, redirect_to: user.roles_chosen ? redirectTo : `/welcome?next=${encodeURIComponent(redirectTo)}` };
}
