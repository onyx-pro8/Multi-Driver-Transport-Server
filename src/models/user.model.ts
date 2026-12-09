import type { UserRole } from "./userRole.model";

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
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}
