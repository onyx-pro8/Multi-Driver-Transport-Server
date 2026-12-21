import type { UserRole } from "./userRole.model";

/** Where a driver stands with the System Admin, who approves each new driver. */
export const DRIVER_APPROVAL_STATUSES = ["pending", "approved", "rejected"] as const;
export type DriverApprovalStatus = (typeof DRIVER_APPROVAL_STATUSES)[number];

/**
 * Database-level shape for `users`. Internal use only — never expose
 * `hashed_password` over the API surface. Use `PublicUser` for responses.
 */
export interface UserRow {
  id: number;
  full_name: string;
  company_name: string;
  email: string;
  hashed_password: string;
  role: UserRole;
  phone: string;
  address: string;
  lat: number | null;
  lng: number | null;
  /** Profile photo on Cloudinary, '' when there is none. */
  avatar_url: string;
  trustworthiness: number;
  is_active: boolean;
  /** Every participant role this account holds (includes the active `role`). */
  roles: UserRole[];
  szp_subject_id: string | null;
  roles_chosen: boolean;
  /** Null unless the account holds the driver role. */
  driver_status: DriverApprovalStatus | null;
  /** What the System Admin wrote with the decision, such as why a driver was not approved. */
  driver_note: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface PublicUser {
  id: number;
  full_name: string;
  company_name: string;
  email: string;
  role: UserRole;
  phone: string;
  address: string;
  lat: number | null;
  lng: number | null;
  /** Profile photo address, '' when there is none. */
  avatar_url: string;
  trustworthiness: number;
  is_active: boolean;
  roles: UserRole[];
  /** True when the account signs in with Safe Zone Patrol. */
  szp_linked: boolean;
  /** False until a new Safe Zone Patrol account has picked its participant roles. */
  roles_chosen: boolean;
  /** Null unless the account holds the driver role; a driver takes deliveries only when "approved". */
  driver_status: DriverApprovalStatus | null;
  /** What the System Admin wrote with the decision, such as why a driver was not approved. */
  driver_note: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserCreateInput {
  full_name: string;
  company_name: string;
  email: string;
  hashed_password: string;
  role: UserRole;
  phone: string;
  address: string;
  lat: number | null;
  lng: number | null;
}

export function toPublicUser(row: UserRow): PublicUser {
  return {
    id: row.id,
    full_name: row.full_name,
    company_name: row.company_name,
    email: row.email,
    role: row.role,
    phone: row.phone,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    avatar_url: row.avatar_url,
    trustworthiness: row.trustworthiness,
    is_active: row.is_active,
    roles: row.roles,
    szp_linked: Boolean(row.szp_subject_id),
    roles_chosen: row.roles_chosen,
    driver_status: row.driver_status,
    driver_note: row.driver_note,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}
