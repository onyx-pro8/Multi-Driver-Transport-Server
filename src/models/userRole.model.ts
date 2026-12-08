/**
 * Participant roles. Internal names stay as they were so the route engine keeps
 * working; the MDTMS screens show the Draft names:
 *   driver   -> Driver / Transporter
 *   sender   -> Seller / Producer
 *   receiver -> Buyer / Purchaser
 *   pitstop  -> Pit-Stop Storage Provider
 *
 * One account can hold several participant roles (`user_roles` table). The
 * `users.role` column is the role the account is currently using.
 */
export const USER_ROLES = ["admin", "driver", "sender", "receiver", "pitstop"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const PUBLIC_USER_ROLES = ["driver", "sender", "receiver", "pitstop"] as const;
export type PublicUserRole = (typeof PUBLIC_USER_ROLES)[number];

export const ROLE_LABELS: Record<UserRole, string> = {
  admin: "System Admin",
  driver: "Driver",
  sender: "Seller",
  receiver: "Buyer",
  pitstop: "Pit-Stop Storage Provider",
};

/** New Safe Zone Patrol accounts start as buyers until they pick their roles. */
export const DEFAULT_PARTICIPANT_ROLE: PublicUserRole = "receiver";

export function isUserRole(value: unknown): value is UserRole {
  return typeof value === "string" && (USER_ROLES as readonly string[]).includes(value);
}

export function isPublicUserRole(value: unknown): value is PublicUserRole {
  return typeof value === "string" && (PUBLIC_USER_ROLES as readonly string[]).includes(value);
}

/** Map legacy 'user' role values onto the new default of 'sender'. */
export function normalizeRole(value: unknown): UserRole {
  if (isUserRole(value)) return value;
  return "sender";
}

/** SQL check expression shared by `users.role` and `user_roles.role`. */
export const ROLE_CHECK_SQL = `role IN ('admin', 'driver', 'sender', 'receiver', 'pitstop', 'user')`;
