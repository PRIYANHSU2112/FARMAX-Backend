import type { FastifyRequest } from 'fastify';

/** What an ads audit row is about (rule 30: configuration, decisions, money requests, exports). */
export type AuditTarget =
  | 'advertiser'
  | 'placement'
  | 'rate_card'
  | 'adjustment'
  | 'review_term'
  | 'booking'
  | 'report'
  | 'invoice';

export interface AuditEntry {
  action: string;
  targetType: AuditTarget;
  targetId: string;
  before?: object | null;
  after?: object | null;
  reason?: string | null;
}

/**
 * Who did it, from where. `userId` null = a system actor (an internal service call, a job); `requestId` ties the row to the request log.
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

/** Staff actor with a user (money requests need a person on both sides). */
export const staffActorOf = (request: FastifyRequest): Actor & { userId: string } => {
  const { userId, ...rest } = actorOf(request);
  if (userId === null) throw new Error('staffActorOf: route is missing the staff guard');
  return { ...rest, userId };
};

/** A service-to-service call (`/internal/*`): no user, but keep the request id. */
export const systemActorOf = (request: FastifyRequest): Actor => ({
  userId: null,
  ip: request.ip,
  requestId: request.id,
});

export const SYSTEM_ACTOR: Actor = { userId: null, ip: null, requestId: null };
