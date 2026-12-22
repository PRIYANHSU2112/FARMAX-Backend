import type { FastifyRequest } from 'fastify';

export type AuditTarget =
  | 'account'
  | 'adjustment'
  | 'settings'
  | 'membership_program'
  | 'membership_run'
  | 'referral'
  | 'referral_code';

export interface AuditEntry {
  action: string;
  targetType: AuditTarget;
  targetId: string;
  before?: object | null;
  after?: object | null;
  reason?: string | null;
}

/**
 * Who did it, from where. `userId` null = a system actor (an internal service call, the expiry
 * job); `requestId` ties the row to the request log.
 */
export interface Actor {
  userId: string | null;
  ip: string | null;
  requestId: string | null;
  /** Token roles: `super_admin` skips maker ≠ checker (isSuperAdmin). Missing = strict. */
  roles?: readonly string[];
}

/** Staff actor of an admin request (the route must run requireStaff first). */
export const actorOf = (request: FastifyRequest): Actor => {
  if (request.user === null) throw new Error('actorOf: route is missing the staff guard');
  return { userId: request.user.id, ip: request.ip, requestId: request.id, roles: request.user.roles };
};

/** A service-to-service call (`/internal/*`): no user, but keep the request id. */
export const systemActorOf = (request: FastifyRequest): Actor => ({
  userId: null,
  ip: request.ip,
  requestId: request.id,
});

export const SYSTEM_ACTOR: Actor = { userId: null, ip: null, requestId: null };
