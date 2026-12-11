import {
  ForbiddenError,
  RateLimitError,
  UnauthorizedError,
  ValidationError,
} from '@farmx/common/errors';
import { authenticate } from '@farmx/common/middleware';
import { adsKeys, hitRateLimit } from '@farmx/infra/redis';
import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';

/**
 * preHandler: fixed-window limit per user (or IP), 1 atomic Redis round trip.
 * Redis down → allow (availability over limiting; money safety never depends on Redis).
 */
export const rateLimit =
  (action: string, limit: number, windowSeconds: number): preHandlerAsyncHookHandler =>
  async (request, reply) => {
    const userId = request.user?.id;
    const key =
      userId === undefined
        ? adsKeys.rateLimit(action, 'ip', request.ip.replaceAll(':', '.'))
        : adsKeys.rateLimit(action, 'user', userId);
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

/** Staff permission keys this service checks (all exist in auth's permissions.catalog.ts). */
export const ADS_PERMISSIONS = new Set([
  'ads.view',
  'ads.authorize',
  'ads.validate',
  'ads.clinical_review',
  'ads.configure',
  'ads.rates_approve',
  'ads.adjust',
  'ads.adjust_approve',
  // D-76 #4 net revenue on Reports › Marketplace.
  'reports.view',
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
  if (!ADS_PERMISSIONS.has(key)) throw new Error(`requirePermission: unknown permission "${key}"`);
  return async (request) => {
    if (request.user === null) throw new UnauthorizedError();
    const allowed = await request.diScope
      .resolve('accessClient')
      .hasPermission(request.user.id, key);
    if (!allowed) throw new ForbiddenError();
  };
};

/** Admin reads: staff + permission. */
export const admin = (permission: string) => [requireStaff, requirePermission(permission)];

/** Admin writes: staff + permission + 60 writes / minute per user. */
export const adminWrite = (permission: string) => [
  requireStaff,
  requirePermission(permission),
  rateLimit('admin-write', 60, 60),
];

/** Vendor permission keys (VENDOR-scoped roles; auth permissions.catalog.ts module vendor_ads). */
export type VendorPermission = 'vendor_ads.view' | 'vendor_ads.manage';

/** The advertiser a vendor request acts for (set by the vendor guard). */
const ADVERTISER = new WeakMap<FastifyRequest, string>();

/** preHandler: valid, non-revoked access token of a VENDOR user with FULL scope. */
const requireVendor: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  const user = request.user;
  if (user?.scope !== 'full') throw new ForbiddenError('Finish MFA enrolment first');
  if (user.userType !== 'VENDOR') throw new ForbiddenError();
};

/**
 * preHandler: the advertiser comes from the caller's VENDOR-scoped grants (never from the URL or
 * body), so one vendor can never reach another's data. A user granted on several advertisers
 * names one with `X-Advertiser-Id`.
 */
const resolveAdvertiser =
  (permission: VendorPermission): preHandlerAsyncHookHandler =>
  async (request) => {
    if (request.user === null) throw new UnauthorizedError();
    const grants = await request.diScope.resolve('accessClient').grants(request.user.id);
    const allowed = Object.entries(grants.vendors)
      .filter(([, keys]) => keys.includes(permission))
      .map(([id]) => id);
    const header = request.headers['x-advertiser-id'];
    const asked = Array.isArray(header) ? header[0] : header;
    const advertiserId = asked ?? (allowed.length === 1 ? allowed[0] : undefined);
    if (advertiserId === undefined && allowed.length > 1)
      throw new ValidationError([
        { path: 'headers.x-advertiser-id', message: 'Choose the advertiser you act for' },
      ]);
    if (advertiserId === undefined || !allowed.includes(advertiserId)) throw new ForbiddenError();
    ADVERTISER.set(request, advertiserId);
  };

/** Vendor reads (`vendor_ads.view`) and writes (`vendor_ads.manage`, 60 / minute per user). */
export const vendor = (permission: VendorPermission) =>
  permission === 'vendor_ads.manage'
    ? [requireVendor, resolveAdvertiser(permission), rateLimit('vendor-write', 60, 60)]
    : [requireVendor, resolveAdvertiser(permission)];

/** Who a vendor request is: the advertiser (from grants) and the user. */
export interface VendorActor {
  advertiserId: string;
  userId: string;
  ip: string | null;
  requestId: string | null;
}

export const vendorOf = (request: FastifyRequest): VendorActor => {
  const advertiserId = ADVERTISER.get(request);
  if (advertiserId === undefined || request.user === null)
    throw new Error('vendorOf: route is missing the vendor guard');
  return { advertiserId, userId: request.user.id, ip: request.ip, requestId: request.id };
};

/** preHandler: valid, non-revoked access token of a CUSTOMER (farmer app). */
const requireCustomer: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  if (request.user?.userType !== 'CUSTOMER') throw new ForbiddenError();
};

/** Farmer app: customer token + `limit` calls per user per minute. */
export const customer = (action: string, limit: number) => [
  requireCustomer,
  rateLimit(action, limit, 60),
];
