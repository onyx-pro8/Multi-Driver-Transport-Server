import crypto from "crypto";

/**
 * Profile photos are kept on Cloudinary (its free plan is enough). The browser
 * uploads the photo straight to Cloudinary with a signature from this API, so
 * the API secret stays on the server and the photo never passes through it.
 * Each account has one photo slot (`<folder>/user_<id>`): a new photo replaces
 * the old one, and removing the photo deletes the file.
 *
 * Settings:
 * - CLOUDINARY_URL=cloudinary://<api key>:<api secret>@<cloud name>, as the
 *   Cloudinary console shows it; or CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY
 *   and CLOUDINARY_API_SECRET.
 * - CLOUDINARY_AVATAR_FOLDER (default "mdtms/avatars"): give each deployment
 *   that shares one Cloudinary account its own folder.
 * - CLOUDINARY_API_BASE and CLOUDINARY_DELIVERY_BASE: only to point at a local
 *   stand-in while testing.
 */

/** Largest photo the browser may send; it shrinks bigger ones first. */
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
const AVATAR_FORMATS = ["jpg", "png", "webp", "gif"] as const;
/** Cloudinary shrinks larger photos to fit this box before storing them. */
const AVATAR_TRANSFORMATION = "c_limit,w_512,h_512";

export interface CloudinaryConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  apiBase: string;
  deliveryBase: string;
  folder: string;
}

function withoutTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** The Cloudinary account to use, or null when photo uploads are not set up. */
export function cloudinaryConfig(env: NodeJS.ProcessEnv = process.env): CloudinaryConfig | null {
  let cloudName = (env.CLOUDINARY_CLOUD_NAME ?? "").trim();
  let apiKey = (env.CLOUDINARY_API_KEY ?? "").trim();
  let apiSecret = (env.CLOUDINARY_API_SECRET ?? "").trim();
  const match = /^cloudinary:\/\/([^:@/]+):([^@/]+)@([^/?#]+)/.exec((env.CLOUDINARY_URL ?? "").trim());
  if (match) {
    apiKey = decodeURIComponent(match[1]);
    apiSecret = decodeURIComponent(match[2]);
    cloudName = match[3];
  }
  if (!cloudName || !apiKey || !apiSecret) return null;
  return {
    cloudName,
    apiKey,
    apiSecret,
    apiBase: withoutTrailingSlash((env.CLOUDINARY_API_BASE ?? "").trim() || "https://api.cloudinary.com"),
    deliveryBase: withoutTrailingSlash((env.CLOUDINARY_DELIVERY_BASE ?? "").trim() || "https://res.cloudinary.com"),
    folder: (env.CLOUDINARY_AVATAR_FOLDER ?? "").trim().replace(/^\/+|\/+$/g, "") || "mdtms/avatars",
  };
}

export function avatarUploadsEnabled(): boolean {
  return cloudinaryConfig() !== null;
}

/** Cloudinary's request signature: the `key=value` pairs sorted and joined with `&`, then the secret, as SHA-1. */
export function cloudinarySignature(params: Record<string, string>, apiSecret: string): string {
  const payload = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&");
  return crypto.createHash("sha1").update(payload + apiSecret).digest("hex");
}

function avatarPublicId(config: CloudinaryConfig, userId: number): string {
  return `${config.folder}/user_${userId}`;
}

function apiUrl(config: CloudinaryConfig, action: "upload" | "destroy"): string {
  return `${config.apiBase}/v1_1/${encodeURIComponent(config.cloudName)}/image/${action}`;
}

export interface AvatarUploadTicket {
  upload_url: string;
  /** Form fields to send along with the file, signature included. Cloudinary accepts them for an hour. */
  fields: Record<string, string>;
  max_bytes: number;
}

/** What the browser needs to upload this account's photo to Cloudinary, or null when uploads are not set up. */
export function createAvatarUploadTicket(userId: number, now = Date.now()): AvatarUploadTicket | null {
  const config = cloudinaryConfig();
  if (!config) return null;
  const params: Record<string, string> = {
    allowed_formats: AVATAR_FORMATS.join(","),
    invalidate: "true",
    overwrite: "true",
    public_id: avatarPublicId(config, userId),
    timestamp: String(Math.floor(now / 1000)),
    transformation: AVATAR_TRANSFORMATION,
  };
  return {
    upload_url: apiUrl(config, "upload"),
    fields: { ...params, api_key: config.apiKey, signature: cloudinarySignature(params, config.apiSecret) },
    max_bytes: AVATAR_MAX_BYTES,
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True only for this account's own photo slot on our Cloudinary account, in the
 * form an upload returns it (`.../image/upload/v<version>/<folder>/user_<id>.<format>`),
 * so nobody can point their profile at a picture somewhere else.
 */
export function isOwnAvatarUrl(userId: number, url: string): boolean {
  const config = cloudinaryConfig();
  if (!config) return false;
  const prefix = escapeRegExp(`${config.deliveryBase}/${config.cloudName}/image/upload/`);
  const slot = escapeRegExp(avatarPublicId(config, userId));
  return new RegExp(`^${prefix}v\\d+/${slot}\\.(?:${AVATAR_FORMATS.join("|")})$`).test(url);
}

/** Delete the account's photo from Cloudinary. A failure only leaves an unused file behind, so it is logged, not thrown. */
export async function deleteAvatarFile(userId: number): Promise<void> {
  const config = cloudinaryConfig();
  if (!config) return;
  const params: Record<string, string> = {
    invalidate: "true",
    public_id: avatarPublicId(config, userId),
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
  const body = new URLSearchParams({
    ...params,
    api_key: config.apiKey,
    signature: cloudinarySignature(params, config.apiSecret),
  });
  try {
    const res = await fetch(apiUrl(config, "destroy"), { method: "POST", body, signal: AbortSignal.timeout(8000) });
    if (!res.ok) console.warn(`[avatar] Cloudinary did not delete the photo of user ${userId} (${res.status})`);
  } catch (err) {
    console.warn(`[avatar] could not reach Cloudinary to delete the photo of user ${userId}:`, err instanceof Error ? err.message : err);
  }
}
