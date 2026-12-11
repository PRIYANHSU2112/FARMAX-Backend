import { ForbiddenError, RateLimitError, UnauthorizedError } from '@farmx/common/errors';
import { authenticate } from '@farmx/common/middleware';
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
}

export const callerOf = (request: FastifyRequest): Caller => {
  const user = request.user;
  if (user === null) throw new Error('callerOf: route is missing the staff guard');
  const access = request.diScope.resolve('accessClient');
  return { userId: user.id, ip: request.ip, requestId: request.id, has: (key) => access.hasPermission(user.id, key) };
};
