import { ForbiddenError, RateLimitError, UnauthorizedError } from '@farmx/common/errors';
import { authenticate } from '@farmx/common/middleware';
import { hitRateLimit, vetKeys } from '@farmx/infra/redis';
import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';

import { Access } from './access.js';

/**
 * Permission keys this service checks (all exist in auth's permissions.catalog.ts, module `vets`).
 *   vets.view       read vet profiles, applications, availability (GLOBAL or a warehouse)
 *   vets.manage     edit profiles / documents / availability, decide applications, block vets
 *   vets.consult    work as a vet (OWN: the vet profile linked to the caller)
 *   vets.configure  settings and option lists (GLOBAL)
 * A warehouse-scoped grant covers FARMX vets of that warehouse; FREELANCE and COMPANY vets need
 * GLOBAL. VET app accounts (D-81) hold only `vets.consult`, on their own profile.
 */
export const VET_PERMISSIONS = new Set([
  'vets.view',
  'vets.manage',
  'vets.consult',
  'vets.configure',
  'vets.labs',
  // D-76 Rx metrics (consult → prescription, prescription → cart).
  'prescriptions.view',
]);

declare module 'fastify' {
  interface FastifyRequest {
    /** The caller's grants, loaded by the staff guard (one Redis round trip). */
    access?: Access;
  }
}

/**
 * Farmer app (`/vet`): a signed-in CUSTOMER with full scope. Which FARM the caller may act for is
 * checked per operation by `FarmAccess` (farm security, D-63): never by this guard alone.
 */
const requireCustomer: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  if (request.user?.scope !== 'full') throw new ForbiddenError('Finish sign-in first');
  if (request.user.userType !== 'CUSTOMER') throw new ForbiddenError();
};

/** Valid, non-revoked access token of an INTERNAL (staff) user with FULL scope + their grants. */
const requireStaff: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  const user = request.user;
  if (user?.scope !== 'full') throw new ForbiddenError('Finish MFA enrolment first');
  if (user.userType !== 'INTERNAL') throw new ForbiddenError();
  request.access = new Access(await request.diScope.resolve('accessClient').grants(user.id));
};

/** D-81: a VET (FarmX Vet app) account works only as its own vet: no staff grants. */
const VET_APP_ACCESS = { permissions: ['vets.consult'], warehouses: {} };

/**
 * D-81 FarmX Vet app account (phone OTP, `app=VET`), full scope. Onboarding routes (apply,
 * invite) need no vet profile yet.
 */
const requireVetUser: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  if (request.user?.scope !== 'full') throw new ForbiddenError('Finish sign-in first');
  if (request.user.userType !== 'VET') throw new ForbiddenError();
};

/**
 * Doctor routes: a VET app account (D-81), or an INTERNAL web-panel account holding
 * `vets.consult`. The service then resolves the caller's vet profile (404 NOT_A_VET).
 */
const requireDoctor: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  const user = request.user;
  if (user?.scope !== 'full') throw new ForbiddenError('Finish sign-in first');
  if (user.userType === 'VET') {
    request.access = new Access(VET_APP_ACCESS);
    return;
  }
  if (user.userType !== 'INTERNAL') throw new ForbiddenError();
  request.access = new Access(await request.diScope.resolve('accessClient').grants(user.id));
  if (!request.access.holdsAnywhere('vets.consult')) throw new ForbiddenError();
};

const known = (key: string): string => {
  if (!VET_PERMISSIONS.has(key)) throw new Error(`unknown permission "${key}"`);
  return key;
};

/** The key held GLOBALLY or at ≥ 1 warehouse (the service checks the exact vet / warehouse). */
const requireAnywhere = (key: string): preHandlerAsyncHookHandler => {
  known(key);
  return async (request) => {
    if (request.access?.holdsAnywhere(key) !== true) throw new ForbiddenError();
  };
};

/** The key must be held GLOBALLY. */
const requireGlobal = (key: string): preHandlerAsyncHookHandler => {
  known(key);
  return async (request) => {
    if (request.access?.isGlobal(key) !== true) throw new ForbiddenError();
  };
};

/** Fixed-window limit per user (or IP), 1 atomic Redis round trip. Redis down → allow (logged). */
export const rateLimit =
  (action: string, limit: number, windowSeconds: number): preHandlerAsyncHookHandler =>
  async (request, reply) => {
    const userId = request.user?.id;
    const key =
      userId === undefined
        ? vetKeys.rateLimit(action, 'ip', request.ip.replaceAll(':', '.'))
        : vetKeys.rateLimit(action, 'user', userId);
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

/** Farmer reads: token + 240 / min. Writes: 60 / min. */
export const farmerRead = [requireCustomer, rateLimit('farmer-read', 240, 60)];
export const farmerWrite = [requireCustomer, rateLimit('farmer-write', 60, 60)];

/** Admin panel: key anywhere (reads) / + 60 writes per minute. GLOBAL-only variants. */
export const staffRead = (key: string) => [requireStaff, requireAnywhere(key)];
export const staffWrite = (key: string) => [
  requireStaff,
  requireAnywhere(key),
  rateLimit('staff-write', 60, 60),
];
export const globalRead = (key: string) => [requireStaff, requireGlobal(key)];
export const globalWrite = (key: string) => [
  requireStaff,
  requireGlobal(key),
  rateLimit('staff-write', 60, 60),
];

/** Doctor (`/vet/doctor`): a VET app account or staff with `vets.consult` (D-81). */
export const doctorRead = [requireDoctor, rateLimit('doctor-read', 240, 60)];
export const doctorWrite = [requireDoctor, rateLimit('doctor-write', 120, 60)];
/** Presence heartbeats every ~30 s per open doctor app / panel. */
export const doctorHeartbeat = [requireDoctor, rateLimit('doctor-heartbeat', 12, 60)];

/** FarmX Vet app onboarding (`/vet/onboarding`): any VET account, with or without a profile. */
export const vetUserRead = [requireVetUser, rateLimit('vet-user-read', 120, 60)];
export const vetUserWrite = [requireVetUser, rateLimit('vet-user-write', 30, 60)];

/** A signed-in farmer (the farm is checked per operation). */
export interface Farmer {
  userId: string;
  requestId: string;
  ip: string | null;
}

export const farmerOf = (request: FastifyRequest): Farmer => {
  if (request.user === null) throw new UnauthorizedError();
  return { userId: request.user.id, requestId: request.id, ip: request.ip };
};

/** Audit actor of a farmer. */
export const farmerActor = (farmer: Farmer) => ({
  userId: farmer.userId,
  type: 'FARMER' as const,
  requestId: farmer.requestId,
  ip: farmer.ip,
});

/** A staff caller (admin or doctor) with their grants. */
export interface Staff {
  userId: string;
  requestId: string;
  ip: string | null;
  access: Access;
  /** Token roles: `super_admin` skips maker ≠ checker (isSuperAdmin). Missing = strict. */
  roles?: readonly string[];
}

export const staffOf = (request: FastifyRequest): Staff => {
  if (request.user === null || request.access === undefined) throw new UnauthorizedError();
  return { userId: request.user.id, requestId: request.id, ip: request.ip, access: request.access, roles: request.user.roles };
};

/** Audit actor of a staff caller (admin = STAFF, the vet themself = VET). */
export const staffActor = (staff: Staff, type: 'STAFF' | 'VET' = 'STAFF') => ({
  userId: staff.userId,
  type,
  requestId: staff.requestId,
  ip: staff.ip,
});

/** D-81: a signed-in FarmX Vet app account (onboarding routes; no vet profile needed). */
export interface VetUser {
  userId: string;
  requestId: string;
  ip: string | null;
}

export const vetUserOf = (request: FastifyRequest): VetUser => {
  if (request.user === null) throw new UnauthorizedError();
  return { userId: request.user.id, requestId: request.id, ip: request.ip };
};

/** Audit actor of a VET app account. */
export const vetUserActor = (user: VetUser) => ({
  userId: user.userId,
  type: 'VET' as const,
  requestId: user.requestId,
  ip: user.ip,
});
