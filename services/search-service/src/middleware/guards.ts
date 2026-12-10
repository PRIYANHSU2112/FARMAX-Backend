import { ForbiddenError, RateLimitError, UnauthorizedError } from '@farmx/common/errors';
import { authenticate } from '@farmx/common/middleware';
import { hitRateLimit, searchKeys } from '@farmx/infra/redis';
import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';

import { Access } from './access.js';

/**
 * Permission keys this service reads (all exist in auth's permissions.catalog.ts):
 *   search.admin     indexes, reindex, failed tasks, analytics (GLOBAL)
 *   catalogue.view   non-public products / diseases (GLOBAL)
 *   warehouse.view   warehouses (GLOBAL or per warehouse)
 *   inventory.view   stock rows (GLOBAL or per warehouse)
 *   orders.view      every order (GLOBAL)
 *   vets.view        every prescription (GLOBAL) · vets.consult  the vet's own prescriptions
 */
export const SEARCH_PERMISSIONS = new Set([
  'search.admin',
  'catalogue.view',
  'warehouse.view',
  'inventory.view',
  'orders.view',
  'vets.view',
  'vets.consult',
]);

declare module 'fastify' {
  interface FastifyRequest {
    /** Grants of a staff caller (one Redis round trip); undefined for customers / anonymous. */
    access?: Access;
  }
}

/** A valid, non-revoked full-scope token of a CUSTOMER or a staff user (staff get their grants). */
const signIn: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  const user = request.user;
  if (user?.scope !== 'full') throw new ForbiddenError('Finish sign-in first');
  if (user.userType === 'INTERNAL')
    request.access = new Access(await request.diScope.resolve('accessClient').grants(user.id));
  else if (user.userType !== 'CUSTOMER') throw new ForbiddenError();
};

/** No `Authorization` header → anonymous (public data only). A bad token is still a 401. */
const optionalSignIn: preHandlerAsyncHookHandler = async function (request, reply) {
  if (request.headers.authorization === undefined) return;
  await signIn.call(this, request, reply);
};

/**
 * The real client address. The gateway APPENDS its peer to `X-Forwarded-For` on /v1/search, so
 * only the last entry is trusted (anything to its left is client-supplied).
 */
export const clientIp = (request: FastifyRequest): string => {
  const header = request.headers['x-forwarded-for'];
  const hops = (Array.isArray(header) ? header.join(',') : (header ?? ''))
    .split(',')
    .map((hop) => hop.trim())
    .filter((hop) => hop !== '');
  return hops.at(-1) ?? request.socket.remoteAddress ?? 'unknown';
};

/** Fixed-window limit per user, or per client IP when anonymous. Redis down → allow. */
export const rateLimit =
  (
    action: string,
    limits: { user: number; ip: number },
    windowSeconds = 60,
  ): preHandlerAsyncHookHandler =>
  async (request, reply) => {
    const userId = request.user?.id;
    const key =
      userId === undefined
        ? searchKeys.rateLimit(action, 'ip', clientIp(request).replace(/[^A-Za-z0-9.]/g, '.'))
        : searchKeys.rateLimit(action, 'user', userId);
    let result;
    try {
      result = await hitRateLimit(
        request.diScope.resolve('redis'),
        key,
        userId === undefined ? limits.ip : limits.user,
        windowSeconds,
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

const requireGlobal = (key: string): preHandlerAsyncHookHandler => {
  if (!SEARCH_PERMISSIONS.has(key)) throw new Error(`unknown permission "${key}"`);
  return async (request) => {
    if (request.access?.isGlobal(key) !== true) throw new ForbiddenError();
  };
};

/** Search: anonymous 300/min per IP (mobile carriers share IPs), signed-in 120/min per user. */
export const searchRead = [optionalSignIn, rateLimit('search', { user: 120, ip: 300 })];
export const suggestRead = [optionalSignIn, rateLimit('suggest', { user: 600, ip: 600 })];
/** Own history: a signed-in customer or staff user. */
export const historyAccess = [signIn, rateLimit('history', { user: 60, ip: 60 })];
/** Admin panel: staff holding the key GLOBALLY. */
export const adminRead = (key: string) => [signIn, requireGlobal(key)];
export const adminWrite = (key: string) => [
  signIn,
  requireGlobal(key),
  rateLimit('admin-write', { user: 30, ip: 30 }),
];

const customerOnly: preHandlerAsyncHookHandler = async (request) => {
  if (request.user?.userType !== 'CUSTOMER')
    throw new ForbiddenError('The assistant is for signed-in customers');
};

/** D-70 assistant: signed-in customers; 10 messages per minute and `daily` per 24 h per user. */
export const assistantSend = (daily: number) => [
  signIn,
  customerOnly,
  rateLimit('assistant', { user: 10, ip: 10 }),
  rateLimit('assistant-day', { user: daily, ip: daily }, 86_400),
];
export const assistantRead = [
  signIn,
  customerOnly,
  rateLimit('assistant-read', { user: 120, ip: 120 }),
];

/** Who is searching: decides the OpenSearch filters (never request parameters). */
export interface SearchCaller {
  kind: 'ANON' | 'CUSTOMER' | 'STAFF';
  userId: string | null;
  access: Access | null;
}

export const searchCallerOf = (request: FastifyRequest): SearchCaller => {
  const user = request.user;
  if (user === null) return { kind: 'ANON', userId: null, access: null };
  return request.access === undefined
    ? { kind: 'CUSTOMER', userId: user.id, access: null }
    : { kind: 'STAFF', userId: user.id, access: request.access };
};

/** A signed-in caller's id (history routes run `signIn` first). */
export const userIdOf = (request: FastifyRequest): string => {
  if (request.user === null) throw new UnauthorizedError();
  return request.user.id;
};

/** Audit actor of an admin action. */
export interface Actor {
  userId: string;
  requestId: string;
  ip: string | null;
}

export const actorOf = (request: FastifyRequest): Actor => ({
  userId: userIdOf(request),
  requestId: request.id,
  ip: clientIp(request),
});
