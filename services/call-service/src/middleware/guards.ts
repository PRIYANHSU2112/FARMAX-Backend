import { ForbiddenError, RateLimitError, UnauthorizedError } from '@farmx/common/errors';
import { VENDOR_ID_HEADER, authenticate, resolveVendorScope } from '@farmx/common/middleware';
import { callKeys, hitRateLimit } from '@farmx/infra/redis';
import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';

/** Permission keys this service checks (all exist in auth's permissions.catalog.ts). */
export const CALL_PERMISSIONS = new Set(['sales.view', 'sales.manage', 'sales.configure', 'leads.view', 'leads.manage']);

/** preHandler: valid, non-revoked access token with FULL scope (any user type). */
const requireUser: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  if (request.user?.scope !== 'full') throw new ForbiddenError('Finish sign-in first');
};

/** preHandler: an INTERNAL (staff) user. */
const requireStaff: preHandlerAsyncHookHandler = async function (request, reply) {
  await requireUser.call(this, request, reply);
  if (request.user?.userType !== 'INTERNAL') throw new ForbiddenError();
};

/** preHandler (after requireStaff): default deny. Unknown keys throw at registration. */
export const requirePermission = (key: string): preHandlerAsyncHookHandler => {
  if (!CALL_PERMISSIONS.has(key)) throw new Error(`requirePermission: unknown permission "${key}"`);
  return async (request) => {
    if (request.user === null) throw new UnauthorizedError();
    const allowed = await request.diScope.resolve('accessClient').hasPermission(request.user.id, key);
    if (!allowed) throw new ForbiddenError();
  };
};

/** Fixed-window limit per user (or IP). Redis down → allow (availability over limiting). */
export const rateLimit =
  (action: string, limit: number, windowSeconds: number): preHandlerAsyncHookHandler =>
  async (request, reply) => {
    const userId = request.user?.id;
    const key =
      userId === undefined
        ? callKeys.rateLimit(action, 'ip', request.ip.replaceAll(':', '.'))
        : callKeys.rateLimit(action, 'user', userId);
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

/** preHandler: a CUSTOMER (farmer) with full scope. Customers act on their own records only. */
export const requireCustomer: preHandlerAsyncHookHandler = async function (request, reply) {
  await requireUser.call(this, request, reply);
  if (request.user?.userType !== 'CUSTOMER') throw new ForbiddenError();
};

/**
 * preHandler: the caller has an ACTIVE expert profile (staff or vendor login). Authorised by
 * identity, not a permission: an expert only ever reads / changes their own profile and queue.
 * The profile id is stored on `request.expertId`.
 */
export const requireExpert: preHandlerAsyncHookHandler = async function (request, reply) {
  await requireUser.call(this, request, reply);
  const user = request.user;
  if (user === null || (user.userType !== 'INTERNAL' && user.userType !== 'VENDOR'))
    throw new ForbiddenError();
  const expertId = await request.diScope.resolve('expertsService').activeIdOfUser(user.id);
  if (expertId === null) throw new ForbiddenError('No active expert profile for this user');
  request.expertId = expertId;
};

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by `requireExpert`. */
    expertId?: string;
  }
}

/** Customer reads: token + 120 / min. */
export const customerRead = [requireCustomer, rateLimit('customer-read', 120, 60)];

/** Expert routes: token + profile + 120 / min. */
export const expert = [requireExpert, rateLimit('expert', 120, 60)];

/** Admin reads: staff + permission. */
export const admin = (permission: string) => [requireStaff, requirePermission(permission)];

/** Admin writes: staff + permission + 60 writes / minute per user. */
export const adminWrite = (permission: string) => [
  requireStaff,
  requirePermission(permission),
  rateLimit('admin-write', 60, 60),
];

// ── D-79 P9 vendor portal + field app (`/vendor/leads|reps|assisted-orders`, `/field`) ─────────

/** Valid, non-revoked access token of a VENDOR (portal / field app) user with FULL scope. */
const requireVendorUser: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  const user = request.user;
  if (user?.scope !== 'full') throw new ForbiddenError('Finish MFA enrolment first');
  if (user.userType !== 'VENDOR') throw new ForbiddenError('This route is for vendor portal users');
};

/** Who acts and for which vendor; `has` = the caller's keys at THAT vendor only. */
export interface VendorCaller {
  userId: string;
  vendorId: string;
  ip: string;
  requestId: string;
  has: (key: string) => boolean;
}

const VENDOR_OF = new WeakMap<FastifyRequest, VendorCaller>();
const LINKED = new Map<string, { status: string | null; at: number }>();

/**
 * Shared vendor guard (D-79 decision 6): the grant names the vendor (X-Vendor-Id when the user has
 * several). No grant → 403; vendor not set up (advertiser not linked yet) → 403 VENDOR_NOT_LINKED;
 * INACTIVE → 403 VENDOR_INACTIVE. Status cached 30 s per instance; vendor-service down → allowed
 * (every query still filters by the grant's vendorId, so isolation never depends on this lookup).
 */
const resolveVendor =
  (permission: string): preHandlerAsyncHookHandler =>
  async (request) => {
    const user = request.user;
    if (user === null) throw new UnauthorizedError();
    const grants = await request.diScope.resolve('accessClient').grants(user.id);
    const header = request.headers[VENDOR_ID_HEADER];
    const vendorId = resolveVendorScope(grants.vendors, permission, typeof header === 'string' ? header : undefined);
    let hit = LINKED.get(vendorId);
    if (hit === undefined || Date.now() - hit.at > 30_000) {
      try {
        hit = { status: await request.diScope.resolve('vendorDirectory').status(vendorId), at: Date.now() };
        if (LINKED.size > 5_000) LINKED.clear();
        LINKED.set(vendorId, hit);
      } catch (err) {
        request.log.warn({ err }, 'vendor status unavailable; allowing (queries are vendor-filtered)');
        hit = { status: 'ACTIVE', at: 0 };
      }
    }
    if (hit.status === null)
      throw new ForbiddenError('Your company is not set up as a FarmX vendor yet', { details: { reason: 'VENDOR_NOT_LINKED' } });
    if (hit.status === 'INACTIVE') throw new ForbiddenError('This vendor account is closed', { details: { reason: 'VENDOR_INACTIVE' } });
    const keys = grants.vendors[vendorId] ?? [];
    VENDOR_OF.set(request, { userId: user.id, vendorId, ip: request.ip, requestId: request.id, has: (key) => keys.includes(key) });
  };

/** Vendor reads: VENDOR user + the permission at one vendor + 120 / min. */
export const vendorRead = (permission: string) => [requireVendorUser, resolveVendor(permission), rateLimit('vendor-read', 120, 60)];

/** Vendor writes: the same + 60 writes / minute per user. */
export const vendorWrite = (permission: string) => [requireVendorUser, resolveVendor(permission), rateLimit('vendor-write', 60, 60)];

export const vendorCallerOf = (request: FastifyRequest): VendorCaller => {
  const caller = VENDOR_OF.get(request);
  if (caller === undefined) throw new Error('vendorCallerOf: route is missing the vendor guard');
  return caller;
};
