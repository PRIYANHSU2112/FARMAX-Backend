/** POST /internal/staff/invitations (warehouse-service "Add employee", D-56). */
export interface InviteStaffInput {
  email: string;
  fullName: string;
  /** A warehouse role template (every permission allows WAREHOUSE scope). */
  roleId: string;
  warehouseId: string;
  /** The staff user who pressed "Add employee" (re-checked here: team_manage + no escalation). */
  invitedByUserId: string;
  reason?: string;
  requestId?: string;
}

export interface InviteStaffResult {
  userId: string;
  /** A new account was created (PENDING_VERIFICATION until the invitation is accepted). */
  created: boolean;
  /** The role was newly granted at this warehouse (false = already held). */
  granted: boolean;
  /** An invitation code was emailed (pending accounts only). */
  invitationSent: boolean;
  status: string;
}

export interface ResendInvitationInput {
  userId: string;
  warehouseId: string;
  requestedByUserId: string;
  requestId?: string;
}

export interface RevokeStaffInput {
  userId: string;
  warehouseId: string;
  /** Only this role; omitted = every role the user holds at the warehouse. */
  roleId?: string;
  revokedByUserId: string;
  reason: string;
  requestId?: string;
}

/** The permission a caller needs at the warehouse to invite or remove staff. */
export const TEAM_MANAGE_PERMISSION = 'warehouse.team_manage';

/** D-67: who may create or suspend a driver-app account (at the driver's warehouse, or GLOBAL for pool drivers). */
export const FLEET_MANAGE_PERMISSION = 'logistics.fleet_manage';

/** POST /internal/staff/logistics-partners (warehouse-service "Add driver" / "Give app access"). */
export interface UpsertLogisticsPartnerInput {
  /** E.164 login phone; it must not belong to another type of account (farmer, staff, vendor). */
  phone: string;
  fullName: string;
  /** Driver's home warehouse; null = shared pool (the caller needs the GLOBAL key). */
  warehouseId: string | null;
  actorUserId: string;
  requestId?: string;
}

export interface UpsertLogisticsPartnerResult {
  userId: string;
  /** false = an existing driver-app account with this phone was linked. */
  created: boolean;
  status: string;
}

/** PATCH /internal/staff/logistics-partners/:userId/status (driver suspended / re-activated). */
export interface SetLogisticsPartnerStatusInput {
  status: 'ACTIVE' | 'SUSPENDED';
  reason: string;
  warehouseId: string | null;
  actorUserId: string;
  requestId?: string;
}
