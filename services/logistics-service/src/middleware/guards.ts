import { ForbiddenError, RateLimitError, UnauthorizedError } from '@farmx/common/errors';
import { authenticate } from '@farmx/common/middleware';
import { hitRateLimit, logisticsKeys } from '@farmx/infra/redis';
import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';

import { Access } from './access.js';

/**
 * Permission keys this service checks (all exist in auth's permissions.catalog.ts). A key may be
 * held GLOBALLY or at one warehouse (D-56); pool drivers / vehicles (no home warehouse) need GLOBAL.
 *   drivers.view               driver / vehicle compliance, documents
 *   drivers.documents_review   approve / reject documents (reviewer ≠ uploader)
 *   logistics.fleet_manage     upload a document for a driver or vehicle
 *   logistics.settings_manage  settings, projections resync, audit (GLOBAL)
 *   logistics.custody_ack      confirm / send back a pickup or drop custody at the node
 *   logistics.exceptions_manage control-tower exceptions (view, acknowledge, resolve)
 */
export const LOGISTICS_PERMISSIONS = new Set([
  'warehouse.view',
  'drivers.view',
  'drivers.documents_review',
  'logistics.fleet_manage',
  'logistics.settings_manage',
  'logistics.custody_ack',
  'logistics.consignment_view',
  'logistics.exceptions_manage',
  'logistics.delivery_override',
  'logistics.fare_rate_manage',
  // D-80 delivery fee rates (admin)
  'delivery_rates.view',
  'delivery_rates.manage',
  'delivery_rates.approve',
  'delivery_margin.view',
  'logistics.statements_view',
  'logistics.statements_approve',
  'logistics.bank_change_approve',
  'logistics.payout_release',
  // D-76 admin metrics (aggregates only)
  'cold_chain.view',
  'reports.view',
]);

/** Warehouse panel (`/logistics`, scoped) or admin panel (`/admin/logistics`, GLOBAL keys only). */
export type Audience = 'panel' | 'admin';

/** The signed-in driver (driver app). */
export interface Driver {
  driverId: string;
  userId: string;
  warehouseId: string | null;
  defaultVehicleId: string | null;
  requestId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** The caller's grants, loaded by the staff guard (one Redis round trip). */
    access?: Access;
    /** The driver profile linked to the caller, loaded by the driver guard. */
    driver?: Omit<Driver, 'requestId'>;
  }
}

/** Valid, non-revoked access token of an INTERNAL (staff) user with FULL scope + their grants. */
const requireStaff: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  const user = request.user;
  if (user?.scope !== 'full') throw new ForbiddenError('Finish MFA enrolment first');
  if (user.userType !== 'INTERNAL') throw new ForbiddenError();
  request.access = new Access(await request.diScope.resolve('accessClient').grants(user.id));
};

/**
 * Driver app: a LOGISTICS_PARTNER token linked to an ACTIVE driver profile (the fleet master's
 * driver with app access). Suspension revokes the sessions in auth; the profile check also stops
 * a driver whose profile was deactivated or deleted.
 */
const requireDriver: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  const user = request.user;
  if (user?.scope !== 'full') throw new ForbiddenError('Finish sign-in first');
  if (user.userType !== 'LOGISTICS_PARTNER') throw new ForbiddenError();
  const me = await request.diScope.resolve('driversService').activeDriverOf(user.id);
  if (me === null)
    throw new ForbiddenError('This account is not linked to an active driver', {
      details: { reason: 'NOT_A_DRIVER' },
    });
  request.driver = me;
};

const known = (key: string): string => {
  if (!LOGISTICS_PERMISSIONS.has(key)) throw new Error(`unknown permission "${key}"`);
  return key;
};

/** Panel: the key held GLOBALLY or at ≥ 1 warehouse (the service checks the exact warehouse). */
const requireAnywhere = (key: string): preHandlerAsyncHookHandler => {
  known(key);
  return async (request) => {
    if (request.access?.holdsAnywhere(key) !== true) throw new ForbiddenError();
  };
};

/** Admin panel / GLOBAL-only actions: the key must be held GLOBALLY. */
const requireGlobal = (key: string): preHandlerAsyncHookHandler => {
  known(key);
  return async (request) => {
    if (request.access?.isGlobal(key) !== true) throw new ForbiddenError();
  };
};

/** Fixed-window limit per user (or IP), 1 atomic Redis round trip. Redis down → allow. */
export const rateLimit =
  (action: string, limit: number, windowSeconds: number): preHandlerAsyncHookHandler =>
  async (request, reply) => {
    const userId = request.user?.id;
    const key =
      userId === undefined
        ? logisticsKeys.rateLimit(action, 'ip', request.ip.replaceAll(':', '.'))
        : logisticsKeys.rateLimit(action, 'user', userId);
    let result;
    try {
      result = await hitRateLimit(request.diScope.resolve('redis'), key, limit, windowSeconds);
    } catch (err) {
      request.log.warn({ err }, 'rate limit store unavailable; allowing');
      return;
    }
    if (!result.allowed) {
      void reply.header('retry-after', String(result.retryAfterSeconds));
      throw new RateLimitError(result.retryAfterSeconds);
    }
  };

/** Read guard: panel = key anywhere; admin = key GLOBALLY. */
export const audRead = (aud: Audience, key: string) =>
  aud === 'admin' ? [requireStaff, requireGlobal(key)] : [requireStaff, requireAnywhere(key)];

/** Write guard (+ 60 writes / minute per user). */
export const audWrite = (aud: Audience, key: string) => [
  ...audRead(aud, key),
  rateLimit('write', 60, 60),
];

/** GLOBAL-only read / write (settings, resync, audit). */
export const globalRead = (key: string) => [requireStaff, requireGlobal(key)];
export const globalWrite = (key: string) => [...globalRead(key), rateLimit('write', 60, 60)];

/** Driver app: reads 120 / min, writes 60 / min per user. */
export const driverRead = [requireDriver, rateLimit('driver-read', 120, 60)];
export const driverWrite = [requireDriver, rateLimit('driver-write', 60, 60)];
/** GPS batches have their own budget (every ~30 s, retried offline). */
export const driverPings = [requireDriver, rateLimit('driver-pings', 60, 60)];

/** Who is acting (audit) and what they may do. Routes run a staff guard first. */
export interface Caller {
  userId: string;
  ip: string | null;
  requestId: string;
  access: Access;
  /** Token roles: `super_admin` skips maker ≠ checker (isSuperAdmin). Missing = strict. */
  roles?: readonly string[];
}

export const callerOf = (request: FastifyRequest): Caller => {
  if (request.user === null || request.access === undefined) throw new UnauthorizedError();
  return { userId: request.user.id, ip: request.ip, requestId: request.id, access: request.access, roles: request.user.roles };
};

export const driverOf = (request: FastifyRequest): Driver => {
  if (request.driver === undefined) throw new UnauthorizedError();
  return { ...request.driver, requestId: request.id };
};

/** Audit actor of a staff caller / of the driver. */
export const actorOf = (caller: Caller) => ({
  userId: caller.userId,
  type: 'STAFF' as const,
  requestId: caller.requestId,
  ip: caller.ip,
});

export const driverActorOf = (driver: Driver) => ({
  userId: driver.userId,
  type: 'DRIVER' as const,
  requestId: driver.requestId,
});
