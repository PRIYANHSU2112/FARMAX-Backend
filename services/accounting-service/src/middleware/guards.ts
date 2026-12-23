import { CHARTERED_ACCOUNTANT_ROLE } from '@farmx/common/auth';
import { ForbiddenError, RateLimitError, UnauthorizedError } from '@farmx/common/errors';
import { authenticate } from '@farmx/common/middleware';
import { accountingKeys, hitRateLimit } from '@farmx/infra/redis';
import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';

/** preHandler: 60 writes / minute per user, 1 Redis round trip; Redis down → allow (DB guards stay). */
const writeLimit: preHandlerAsyncHookHandler = async (request, reply) => {
  if (request.user === null) throw new UnauthorizedError();
  let result;
  try {
    result = await hitRateLimit(
      request.diScope.resolve('redis'),
      accountingKeys.rateLimit('admin-write', request.user.id),
      60,
      60,
    );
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
export const ACCOUNTING_PERMISSIONS = new Set([
  'accounting.view',
  'accounting.manage',
  'accounting.approve',
  'accounting.close',
  'accounting.reopen',
]);

/** preHandler: valid, non-revoked access token of an INTERNAL (staff) user with FULL scope. */
const requireStaff: preHandlerAsyncHookHandler = async function (request, reply) {
  await authenticate(request.diScope.resolve('tokenVerifier')).call(this, request, reply);
  const user = request.user;
  if (user?.scope !== 'full') throw new ForbiddenError('Finish MFA enrolment first');
  if (user.userType !== 'INTERNAL') throw new ForbiddenError();
};

/** preHandler (after requireStaff): default deny. Unknown keys throw at registration. */
const requirePermission = (key: string): preHandlerAsyncHookHandler => {
  if (!ACCOUNTING_PERMISSIONS.has(key))
    throw new Error(`requirePermission: unknown permission "${key}"`);
  return async (request) => {
    if (request.user === null) throw new UnauthorizedError();
    if (!(await request.diScope.resolve('accessClient').hasPermission(request.user.id, key)))
      throw new ForbiddenError();
  };
};

/** The CA reads and never writes, whatever other role was added by mistake. */
const refuseCa: preHandlerAsyncHookHandler = async (request) => {
  if (request.user?.roles.includes(CHARTERED_ACCOUNTANT_ROLE) === true)
    throw new ForbiddenError('The Chartered Accountant login is read-only', {
      details: { reason: 'CA_READ_ONLY' },
    });
};

/** Reads: staff + permission. */
export const admin = (permission: string) => [requireStaff, requirePermission(permission)];

/** Writes: staff + permission, never the CA, 60 / minute per user. */
export const adminWrite = (permission: string) => [
  requireStaff,
  requirePermission(permission),
  refuseCa,
  writeLimit,
];

/** Who acts. */
export interface Caller {
  userId: string;
  ip: string | null;
  requestId: string;
  roles: readonly string[];
}

export const callerOf = (request: FastifyRequest): Caller => {
  const user = request.user;
  if (user === null) throw new Error('callerOf: route is missing the staff guard');
  return { userId: user.id, ip: request.ip, requestId: request.id, roles: user.roles };
};
