import { ForbiddenError, RateLimitError, UnauthorizedError } from '@farmx/common/errors';
import { VENDOR_ID_HEADER, authenticate, resolveVendorScope } from '@farmx/common/middleware';
import { hitRateLimit, vendorKeys } from '@farmx/infra/redis';
import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';

/** preHandler: fixed-window limit per user, 1 Redis round trip; Redis down → allow (DB guards stay). */
const rateLimit =
  (action: string, limit: number, windowSeconds: number): preHandlerAsyncHookHandler =>
  async (request, reply) => {
    const userId = request.user?.id;
    const key =
      userId === undefined
        ? vendorKeys.rateLimit(action, 'ip', request.ip.replaceAll(':', '.'))
        : vendorKeys.rateLimit(action, 'user', userId);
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

/** Staff permission keys this service checks (all exist in auth's permissions.catalog.ts, GLOBAL). */
export const VENDOR_PERMISSIONS = new Set([
  'settlements.view',
  'settlements.manage',
  'settlements.approve',
  // Super Admin only (non-assignable): dual control, reversal approval.
  'settlements.reverse',
  'settlements.export',
  // D-79 vendor platform (staff side).
  'vendors.view',
  'vendors.update',
  'vendors.kyc_review',
  'vendors.kyc_view',
  'vendors.kyc_delete',
  'vendors.approve',
  'vendors.suspend',
  'vendors.export',
  'vendors.manage',
  'vendors.onboard',
  'vendors.agreements',
  'vendors.catalogue_review',
  'procurement.view',
  'procurement.manage',
  'procurement.approve',
  'liquidation.view',
  'liquidation.approve',
  'liquidation.approve_deep',
]);

/** preHandler: valid, non-revoked access token of an INTERNAL (staff) user with FULL scope. */
const requireStaff: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  const user = request.user;
  if (user?.scope !== 'full') throw new ForbiddenError('Finish MFA enrolment first');
  if (user.userType !== 'INTERNAL') throw new ForbiddenError();
};

/** preHandler (after requireStaff): default deny. Unknown keys throw at registration. */
const requirePermission = (key: string): preHandlerAsyncHookHandler => {
  if (!VENDOR_PERMISSIONS.has(key)) throw new Error(`requirePermission: unknown permission "${key}"`);
  return async (request) => {
    if (request.user === null) throw new UnauthorizedError();
    if (!(await request.diScope.resolve('accessClient').hasPermission(request.user.id, key))) throw new ForbiddenError();
  };
};

/** Admin reads: staff + permission. */
export const admin = (permission: string) => [requireStaff, requirePermission(permission)];

/** Admin writes: staff + permission + 60 writes / minute per user. */
export const adminWrite = (permission: string) => [requireStaff, requirePermission(permission), rateLimit('admin-write', 60, 60)];

/** Who acts (staff), and a check of another permission (SoD / dual control decisions). */
export interface Caller {
  userId: string;
  ip: string | null;
  requestId: string;
  has(key: string): Promise<boolean>;
  /** Token roles: `super_admin` skips maker ≠ checker (isSuperAdmin). Missing = strict. */
  roles?: readonly string[];
}

export const callerOf = (request: FastifyRequest): Caller => {
  const user = request.user;
  if (user === null) throw new Error('callerOf: route is missing the staff guard');
  const access = request.diScope.resolve('accessClient');
  return { userId: user.id, ip: request.ip, requestId: request.id, has: (key) => access.hasPermission(user.id, key), roles: user.roles };
};

// ── D-79 vendor portal guard ───────────────────────────────────────────────────────────────

/** preHandler: valid, non-revoked access token of a VENDOR (portal) user with FULL scope. */
const requireVendorUser: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  const user = request.user;
  if (user?.scope !== 'full') throw new ForbiddenError('Finish MFA enrolment first');
  if (user.userType !== 'VENDOR') throw new ForbiddenError('This route is for vendor portal users');
};

interface VendorScope {
  vendorId: string;
  permissions: readonly string[];
}
const SCOPES = new WeakMap<FastifyRequest, VendorScope>();
const LINKED = new Map<string, { status: string | null; at: number }>();

/** Profile status of a scope id, cached 30 s (null = no profile: an unlinked advertiser id). */
const linkedStatus = async (request: FastifyRequest, id: string): Promise<string | null> => {
  const hit = LINKED.get(id);
  if (hit !== undefined && Date.now() - hit.at < 30_000) return hit.status;
  const row = await request.diScope.resolve('profilesService').scope(id);
  if (LINKED.size > 5_000) LINKED.clear();
  LINKED.set(id, { status: row?.status ?? null, at: Date.now() });
  return row?.status ?? null;
};

/**
 * Shared vendor guard (D-79 decision 6): the grant names the vendor (X-Vendor-Id when the user
 * has several). No grant → 403; a grant on an advertiser not linked to a vendor yet → 403
 * VENDOR_NOT_LINKED; a rolled-back vendor → 403 VENDOR_INACTIVE. Records of other vendors are
 * filtered out by the repositories (404).
 */
const resolveScope =
  (permission: string): preHandlerAsyncHookHandler =>
  async (request) => {
    const user = request.user;
    if (user === null) throw new UnauthorizedError();
    const grants = await request.diScope.resolve('accessClient').grants(user.id);
    const header = request.headers[VENDOR_ID_HEADER];
    const vendorId = resolveVendorScope(grants.vendors, permission, typeof header === 'string' ? header : undefined);
    const status = await linkedStatus(request, vendorId);
    if (status === null)
      throw new ForbiddenError('Your company is not set up as a FarmX vendor yet', { details: { reason: 'VENDOR_NOT_LINKED' } });
    if (status === 'INACTIVE') throw new ForbiddenError('This vendor account is closed', { details: { reason: 'VENDOR_INACTIVE' } });
    SCOPES.set(request, { vendorId, permissions: grants.vendors[vendorId] ?? [] });
  };

/** Vendor reads: VENDOR user + the permission at one vendor. */
export const vendor = (permission: string) => [requireVendorUser, resolveScope(permission)];

/** Vendor writes: the same + 60 writes / minute per user. */
export const vendorWrite = (permission: string) => [requireVendorUser, resolveScope(permission), rateLimit('vendor-write', 60, 60)];

/** The acting vendor user (after vendor()/vendorWrite()). */
export interface VendorCaller {
  userId: string;
  vendorId: string;
  ip: string | null;
  requestId: string;
  /** Another vendor permission at the same vendor (section filters, SoD). */
  has(key: string): boolean;
}

export const vendorCallerOf = (request: FastifyRequest): VendorCaller => {
  const scope = SCOPES.get(request);
  const user = request.user;
  if (scope === undefined || user === null) throw new Error('vendorCallerOf: route is missing the vendor guard');
  return { userId: user.id, vendorId: scope.vendorId, ip: request.ip, requestId: request.id, has: (key) => scope.permissions.includes(key) };
};

/** Any signed-in vendor portal user (shared reference data: nodes, territories, reason codes). */
export const vendorUser = [requireVendorUser];

/** Public routes (onboarding, master #17/#18): per-IP limit only. */
export const publicLimit = (action: string, limit: number, windowSeconds: number) => [rateLimit(action, limit, windowSeconds)];
