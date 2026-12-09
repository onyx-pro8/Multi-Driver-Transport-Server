import { pool } from "../database";
import type { UserRow } from "../models/user.model";
import type { ProfileUpdate } from "../schemas/profile.schema";
import { AuthError, getUserById } from "./auth.service";
import { deleteAvatarFile, isOwnAvatarUrl } from "./avatarUpload.service";

/** Save the changes a user makes to their own profile and return the account as it now is. */
export async function updateProfile(userId: number, changes: ProfileUpdate): Promise<UserRow> {
  const current = await getUserById(userId);
  if (!current) throw new AuthError("Account not found", 404);

  const params: unknown[] = [userId];
  const sets: string[] = [];
  const set = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };

  if (changes.full_name !== undefined) set("full_name", changes.full_name);
  if (changes.company_name !== undefined) set("company_name", changes.company_name);
  if (changes.phone !== undefined) set("phone", changes.phone);
  if (changes.address !== undefined) set("address", changes.address);
  // The schema only lets both coordinates through together.
  if (changes.lat !== undefined && changes.lng !== undefined) {
    set("lat", changes.lat);
    set("lng", changes.lng);
  }

  let photoRemoved = false;
  if (changes.avatar_url !== undefined && changes.avatar_url !== current.avatar_url) {
    if (changes.avatar_url !== "" && !isOwnAvatarUrl(userId, changes.avatar_url)) {
      throw new AuthError("Upload the photo with the Change photo button", 400);
    }
    set("avatar_url", changes.avatar_url);
    photoRemoved = changes.avatar_url === "";
  }

  if (sets.length > 0) {
    await pool.query(`UPDATE users SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $1`, params);
  }
  if (photoRemoved) await deleteAvatarFile(userId);

  const updated = await getUserById(userId);
  if (!updated) throw new AuthError("Account not found", 404);
  return updated;
}
