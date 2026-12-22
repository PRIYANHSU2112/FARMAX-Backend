import type { CursorQuery } from '@farmx/common/types';

export const USER_TYPES = ['INTERNAL', 'CUSTOMER', 'VENDOR', 'LOGISTICS_PARTNER', 'VET'] as const;
export type UserType = (typeof USER_TYPES)[number];

export const USER_STATUSES = [
  'PENDING_VERIFICATION',
  'ACTIVE',
  'LOCKED',
  'SUSPENDED',
  'DEACTIVATED',
  /** Self-requested deletion in its grace period (set only by the deletion feature). */
  'PENDING_DELETION',
] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

/** Statuses an admin may set. LOCKED / PENDING_VERIFICATION are set by the security flows. */
export const ADMIN_SETTABLE_STATUSES = ['ACTIVE', 'SUSPENDED', 'DEACTIVATED'] as const;
export type AdminSettableStatus = (typeof ADMIN_SETTABLE_STATUSES)[number];

/** MFA cannot be turned off for these user types (FR-REG-18). */
export const MFA_MANDATORY_TYPES: readonly UserType[] = ['INTERNAL', 'VENDOR'];

export const SCOPE_TYPES = ['GLOBAL', 'WAREHOUSE', 'REGION', 'VENDOR', 'OWN'] as const;
export type ScopeType = (typeof SCOPE_TYPES)[number];

/** A user row as the repository returns it (never includes credentials). */
export interface UserRecord {
  id: string;
  userType: UserType;
  email: string | null;
  emailVerifiedAt: Date | null;
  phone: string | null;
  phoneVerifiedAt: Date | null;
  username: string | null;
  fullName: string;
  displayName: string | null;
  avatarUrl: string | null;
  employeeCode: string | null;
  preferredLanguage: string;
  timezone: string;
  dateFormat: string;
  defaultWarehouseId: string | null;
  preferencesVersion: number;
  dateOfBirth: Date | null;
  gender: string | null;
  addresses: unknown;
  department: string | null;
  reportingToUserId: string | null;
  joinedAt: Date | null;
  employmentType: string | null;
  status: UserStatus;
  statusReason: string | null;
  statusChangedAt: Date | null;
  mfaRequired: boolean;
  mustChangePassword: boolean;
  lastLoginAt: Date | null;
  createdByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export interface UserRoleView {
  roleKey: string;
  roleName: string;
  scopeType: string;
  scopeId: string | null;
  expiresAt: string | null;
}

/** API representation. */
export interface UserView {
  id: string;
  userType: UserType;
  email: string | null;
  emailVerified: boolean;
  phone: string | null;
  phoneVerified: boolean;
  username: string | null;
  fullName: string;
  displayName: string | null;
  avatarUrl: string | null;
  employeeCode: string | null;
  preferredLanguage: string;
  timezone: string;
  /** D-78 C54 personal (self-service). */
  dateOfBirth: string | null;
  gender: string | null;
  addresses: Addresses | null;
  /** D-78 C54 work details (administrator only). */
  department: string | null;
  reportingToUserId: string | null;
  joinedAt: string | null;
  employmentType: string | null;
  status: UserStatus;
  statusReason: string | null;
  statusChangedAt: string | null;
  mfaRequired: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  roles: UserRoleView[];
}

export interface UserListQuery extends CursorQuery {
  /** Matches email, phone, username, full name or employee code. */
  q?: string;
  status?: UserStatus;
  userType?: UserType;
  includeDeleted: boolean;
}

/** A role (and scope) to assign; validated by the access feature. */
export interface RoleChoice {
  roleKey: string;
  scopeType: ScopeType;
  scopeId?: string | null;
}

/** Minimal user columns for authentication decisions (auth feature). */
export interface LoginUserRecord {
  id: string;
  userType: UserType;
  status: UserStatus;
  deletedAt: Date | null;
  mfaRequired: boolean;
  mustChangePassword: boolean;
  email: string | null;
  phone: string | null;
  username: string | null;
  fullName: string;
}

/** GET /admin/users/stats (IST days, both inclusive). */
export interface UserStatsQuery {
  from: string;
  to: string;
  userType?: UserType;
}

/** Accounts created in the range. */
export interface UserStatsView {
  from: string;
  to: string;
  total: number;
  byStatus: Partial<Record<UserStatus, number>>;
  byUserType: Partial<Record<UserType, number>>;
}

/** GET /admin/users/lookup: names for ids shown in admin lists. */
export interface UserNameView {
  id: string;
  fullName: string;
  userType: UserType;
  phone: string | null;
  employeeCode: string | null;
}

/** GET /me: profile + roles + effective permissions + security flags. */
export interface MeView extends UserView {
  /** D-78 C54: the manager named in reportingToUserId. */
  reportingTo: { id: string; fullName: string } | null;
  permissions: string[];
  mfaEnabled: boolean;
  mfaRequired: boolean;
}

export interface CreateUserInput {
  userType: UserType;
  email?: string;
  phone?: string;
  username?: string;
  fullName: string;
  displayName?: string;
  employeeCode?: string;
  preferredLanguage?: string;
  timezone?: string;
  mfaRequired?: boolean;
  /** Optional first password; the user must change it at first login. */
  temporaryPassword?: string;
  /** Optional initial roles (needs `roles.assign`). */
  roles?: RoleChoice[];
  reason?: string;
}

export interface UpdateUserInput {
  email?: string;
  phone?: string;
  username?: string;
  fullName?: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  employeeCode?: string | null;
  preferredLanguage?: string;
  timezone?: string;
  mfaRequired?: boolean;
  department?: string | null;
  reportingToUserId?: string | null;
  joinedAt?: string | null;
  employmentType?: string | null;
  reason?: string;
}

/** PUT /admin/users/:id/roles — the complete role set (replaces the current one). */
export interface SetRolesInput {
  roles: RoleChoice[];
  reason: string;
}

export interface ChangeStatusInput {
  status: AdminSettableStatus;
  reason: string;
}

export interface ReasonInput {
  reason: string;
}

export interface ForceLogoutResult {
  revokedSessions: number;
  /** false if Redis was unavailable: live access tokens then expire within 15 minutes. */
  accessTokensBlocked: boolean;
}

/** `/internal/users/:id/contact`: what notification-service needs to deliver (no credentials). */
export interface UserContact {
  id: string;
  userType: UserType;
  status: UserStatus;
  fullName: string;
  email: string | null;
  emailVerified: boolean;
  phone: string | null;
  phoneVerified: boolean;
  preferredLanguage: string;
}

/** PATCH /me (CUSTOMER self-service). Phone changes go through the OTP flow instead. */
export interface UpdateMeInput {
  fullName?: string;
  email?: string;
  avatarUrl?: string | null;
  /** D-78 C54: any account type. */
  dateOfBirth?: string | null;
  gender?: string | null;
  addresses?: Addresses | null;
}

export interface Address {
  line1: string;
  line2?: string | null;
  city: string;
  district?: string | null;
  stateCode?: string | null;
  pinCode: string;
}
export interface Addresses {
  current: Address | null;
  permanent: Address | null;
}

/** D-78 N28 / N34. Language: English only for now. */
export interface PreferencesView {
  defaultWarehouseId: string | null;
  language: string;
  timezone: string;
  dateFormat: string;
  version: number;
}
export interface PreferencesInput {
  expectedVersion: number;
  defaultWarehouseId?: string | null;
  language?: string;
  timezone?: string;
  dateFormat?: string;
}

/** D-78 N26 / N27 query. */
export interface ActivityQuery {
  from?: string;
  to?: string;
  type?: string;
  cursor?: string;
  limit: number;
}
