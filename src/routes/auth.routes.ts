import { Request, Response, Router } from "express";
import { AuthenticatedRequest, requireAuth } from "../dependencies/auth.middleware";
import {
  forgotPasswordSchema,
  loginSchema,
  refreshSchema,
  registerSchema,
  resetPasswordSchema,
} from "../schemas/auth.schema";
import { z } from "zod";
import { PUBLIC_USER_ROLES, USER_ROLES } from "../models/userRole.model";
import { toPublicUser } from "../models/user.model";
import {
  ParticipantError,
  setParticipantRoles,
  switchActiveRole,
} from "../services/participants.service";
import { completeSzpLogin, getSzpConfig, startSzpLogin } from "../services/szpAuth.service";
import { profileUpdateSchema } from "../schemas/profile.schema";
import { updateProfile } from "../services/profile.service";
import {
  AVATAR_MAX_BYTES,
  avatarUploadsEnabled,
  createAvatarUploadTicket,
} from "../services/avatarUpload.service";
import {
  AuthError,
  forgotPassword,
  getUserById,
  loginUser,
  logoutUser,
  refreshSession,
  registerUser,
  resetPassword,
} from "../services/auth.service";

export const authRouter = Router();

function handleAuthError(res: Response, err: unknown): void {
  if (err instanceof AuthError || err instanceof ParticipantError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : "Authentication failed";
  console.error("[auth]", err);
  res.status(500).json({ error: message });
}

authRouter.post("/register", async (req: Request, res: Response) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: "Validation failed",
      details: parsed.error.flatten().fieldErrors,
    });
  }
  try {
    const { user, tokens } = await registerUser(parsed.data);
    res.status(201).json({ user, ...tokens });
  } catch (err) {
    handleAuthError(res, err);
  }
});

authRouter.post("/login", async (req: Request, res: Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: "Validation failed",
      details: parsed.error.flatten().fieldErrors,
    });
  }
  try {
    const { user, tokens } = await loginUser(parsed.data);
    res.json({ user, ...tokens });
  } catch (err) {
    handleAuthError(res, err);
  }
});

authRouter.post("/refresh", async (req: Request, res: Response) => {
  const parsed = refreshSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: "Validation failed",
      details: parsed.error.flatten().fieldErrors,
    });
  }
  try {
    const tokens = await refreshSession(parsed.data.refresh_token);
    res.json(tokens);
  } catch (err) {
    handleAuthError(res, err);
  }
});

authRouter.post("/logout", async (req: AuthenticatedRequest, res: Response) => {
  const refreshToken = typeof req.body?.refresh_token === "string" ? req.body.refresh_token : undefined;
  try {
    await logoutUser(refreshToken, undefined);
    res.status(204).send();
  } catch (err) {
    handleAuthError(res, err);
  }
});

authRouter.post("/forgot-password", async (req: Request, res: Response) => {
  const parsed = forgotPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: "Validation failed",
      details: parsed.error.flatten().fieldErrors,
    });
  }
  try {
    const result = await forgotPassword(parsed.data);
    res.json(result);
  } catch (err) {
    handleAuthError(res, err);
  }
});

authRouter.post("/reset-password", async (req: Request, res: Response) => {
  const parsed = resetPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: "Validation failed",
      details: parsed.error.flatten().fieldErrors,
    });
  }
  try {
    await resetPassword(parsed.data);
    res.json({ message: "Password updated. Please log in again." });
  } catch (err) {
    handleAuthError(res, err);
  }
});

authRouter.get("/me", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  res.json({ user: req.user });
});

/** Change your own name, company, phone, location or photo. Email and the join date stay as they are. */
authRouter.patch("/me", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = profileUpdateSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    const { formErrors, fieldErrors } = parsed.error.flatten();
    return res.status(400).json({ error: formErrors[0] ?? "Validation failed", details: fieldErrors });
  }
  try {
    const user = await updateProfile(req.userId!, parsed.data);
    res.json({ user: toPublicUser(user) });
  } catch (err) {
    handleAuthError(res, err);
  }
});

/** Whether profile photos can be uploaded on this server. */
authRouter.get("/avatar/config", requireAuth, (_req: AuthenticatedRequest, res: Response) => {
  res.json({ enabled: avatarUploadsEnabled(), max_bytes: AVATAR_MAX_BYTES });
});

/** A signed ticket to upload your profile photo straight to Cloudinary. */
authRouter.post("/me/avatar/upload", requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const ticket = createAvatarUploadTicket(req.userId!);
  if (!ticket) return res.status(503).json({ error: "Photo uploads are not set up on this server" });
  res.json(ticket);
});

// ---------------------------------------------------------------------------
// Safe Zone Patrol sign-in (Draft step 1) and participant types (Draft step 2)
// ---------------------------------------------------------------------------

/** Whether "Continue with Safe Zone Patrol" is available on this server. */
authRouter.get("/szp/config", (_req: Request, res: Response) => {
  res.json({ enabled: getSzpConfig() !== null });
});

/** Start a sign-in: returns the SZP connect URL to send the browser to. */
authRouter.post("/szp/start", async (req: Request, res: Response) => {
  try {
    const result = await startSzpLogin(req.body?.redirect_to);
    res.json(result);
  } catch (err) {
    handleAuthError(res, err);
  }
});

const szpCallbackSchema = z.object({
  code: z.string().trim().min(8).max(4096),
  state: z.string().trim().min(8).max(200),
});

/** Finish a sign-in: swaps the SZP code for an MDTMS session. */
authRouter.post("/szp/callback", async (req: Request, res: Response) => {
  const parsed = szpCallbackSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: "Missing sign-in code or state" });
  }
  try {
    const { user, tokens, redirect_to } = await completeSzpLogin(parsed.data.code, parsed.data.state);
    res.json({ user, ...tokens, redirect_to });
  } catch (err) {
    handleAuthError(res, err);
  }
});

const participantRolesSchema = z.object({
  roles: z.array(z.enum(PUBLIC_USER_ROLES)).min(1, "Choose at least one participant type").max(4),
  active_role: z.enum(PUBLIC_USER_ROLES).optional(),
  company_name: z.string().trim().max(120).optional(),
  phone: z.string().trim().max(32).optional(),
  address: z.string().trim().max(300).optional(),
  lat: z.number().min(-90).max(90).optional().nullable(),
  lng: z.number().min(-180).max(180).optional().nullable(),
});

/** Save the participant types this account takes part as. */
authRouter.put("/roles", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = participantRolesSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Validation failed",
      details: parsed.error.flatten().fieldErrors,
    });
  }
  try {
    const { roles, active_role, ...profile } = parsed.data;
    await setParticipantRoles(req.userId!, roles, active_role, profile);
    const user = await getUserById(req.userId!);
    res.json({ user: user ? toPublicUser(user) : null });
  } catch (err) {
    handleAuthError(res, err);
  }
});

const switchRoleSchema = z.object({ role: z.enum(USER_ROLES) });

/** Switch the dashboard to another participant type the account holds. */
authRouter.post("/switch-role", requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = switchRoleSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: "Unknown participant type" });
  }
  try {
    await switchActiveRole(req.userId!, parsed.data.role);
    const user = await getUserById(req.userId!);
    res.json({ user: user ? toPublicUser(user) : null });
  } catch (err) {
    handleAuthError(res, err);
  }
});
