import { ForbiddenError, RateLimitError, UnauthorizedError } from '@farmx/common/errors';
import { VENDOR_ID_HEADER, authenticate, resolveVendorScope } from '@farmx/common/middleware';
import { hitRateLimit, warehouseKeys } from '@farmx/infra/redis';
import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';

import { Access } from './access.js';

/**
 * Permission keys this service checks (must exist in auth's permissions.catalog.ts). Scoped:
 * a key may be held GLOBALLY or at one warehouse only (D-56).
 */
export const WAREHOUSE_PERMISSIONS = new Set([
  'warehouse.view',
  'warehouse.configure',
  'warehouse.operate',
  'warehouse.bank_manage',
  // D-78 D5 supplier invoices.
  'accounting.verify',
  'accounting.post',
  'warehouse.create',
  'warehouse.status_change',
  'warehouse.team_manage',
  // D-57 (stock + fulfilment)
  'inventory.view',
  'inventory.configure',
  'inventory.receive',
  'inventory.pick',
  'inventory.transfer',
  'inventory.exception_raise',
  // D-77 W15: resolution approval (≠ raiser / investigator)
  'inventory.exception_approve',
  // Request only (warehouse panel); deciding stays with inventory.adjust / adjust_major.
  'inventory.adjust_request',
  'inventory.adjust',
  'inventory.quarantine_release',
  'inventory.write_off',
  'inventory.restock_request',
  'inventory.restock_approve',
  'inventory.lifecycle_approve',
  'quality.view',
  'quality.hold_create',
  'quality.hold_release',
  // D-77 W14: QA decision on investigations and write-offs (GLOBAL)
  'quality.deviation_close',
  'vendors.manage',
  'fulfilment.view',
  'fulfilment.manage',
  'fulfilment.reallocate',
  'fulfilment.fefo_override',
  'fulfilment.supervise',
  'compliance.review',
  // D-77 W20.06: licence / Rx rule versions (checker, GLOBAL)
  'compliance.rule_approve',
  'routing.manage',
  'orders.update',
  'orders.cancel',
  'logistics.dispatch_assign',
  'logistics.consignment_view',
  'logistics.delivery_override',
  'logistics.delivery_exception_manage',
  'logistics.fleet_manage',
  'logistics.delivery_confirm',
  // D-77 W10 cold rooms: readings, excursions, devices, policies
  'cold_chain.view',
  'cold_chain.manage',
  // D-77 W17 returns (warehouse side: pickup, cancel; receiving uses inventory.receive).
  'returns.view',
  'returns.manage',
  // D-67 cold-chain assets (shippers, loggers, coolant)
  'logistics.assets_manage',
  // D-62 gate & weighbridge
  'gate.view',
  'gate.operate',
  'gate.approve',
  'gate.security',
  'gate.configure',
  // D-74 Figma v2: receiving (W6), labels (W7), put-away / floor (W8), counts (W13), approval matrix
  'receiving.inspect',
  'receiving.grn',
  // D-78 (D3): approve / reject a submitted GRN (GLOBAL, approval matrix subject GRN)
  'receiving.grn_approve',
  'receiving.debit_note_manage',
  'receiving.variance_approve',
  'receiving.debit_note_approve',
  'labels.manage',
  'labels.reprint_approve',
  'putaway.assign',
  'putaway.approve',
  'floor.move',
  'counts.manage',
  'counts.count',
  'inventory.adjust_major',
  'quality.release_local',
  // D-76 admin metrics (aggregates only)
  'reports.view',
  'traceability.coa_view',
  'vendors.view',
  'catalogue.view',
  // D-77 W19.02 ownership rule checker; W21.09 valuation review / lock (GLOBAL)
  'vendors.approve',
  'settlements.approve',
]);

/**
 * D-57 audiences (same handlers): the warehouse panel (`/wms`, scoped to the caller's
 * warehouses) and the admin panel (`/admin/wms`, GLOBAL grants only, every warehouse).
 */
export type Audience = 'panel' | 'admin';

/** Admin panel: the key must be held GLOBALLY (else 403). */
export const requireGlobal = (key: string): preHandlerAsyncHookHandler => {
  if (!WAREHOUSE_PERMISSIONS.has(key))
    throw new Error(`requireGlobal: unknown permission "${key}"`);
  return async (request) => {
    if (request.access?.isGlobal(key) !== true) throw new ForbiddenError();
  };
};

declare module 'fastify' {
  interface FastifyRequest {
    /** The caller's grants, loaded by the staff guard (one Redis round trip). */
    access?: Access;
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

/** D-57b customer app (`/v1/shipments`): a signed-in CUSTOMER (own orders only, checked later). */
export const requireCustomer: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  if (request.user?.userType !== 'CUSTOMER') throw new ForbiddenError();
};

/**
 * Coarse check at the route: the key is held GLOBALLY or at ≥ 1 warehouse (else 403). The
 * service then checks the exact warehouse (`Access.require`): out of scope → 404.
 */
export const requireAnywhere = (key: string): preHandlerAsyncHookHandler => {
  if (!WAREHOUSE_PERMISSIONS.has(key))
    throw new Error(`requireAnywhere: unknown permission "${key}"`);
  return async (request) => {
    if (request.access?.holdsAnywhere(key) !== true) throw new ForbiddenError();
  };
};

/** Fixed-window limit per user, 1 atomic Redis round trip. Redis down → allow. */
export const rateLimit =
  (action: string, limit: number, windowSeconds: number): preHandlerAsyncHookHandler =>
  async (request, reply) => {
    const userId = request.user?.id;
    const key =
      userId === undefined
        ? warehouseKeys.rateLimit(action, 'ip', request.ip.replaceAll(':', '.'))
        : warehouseKeys.rateLimit(action, 'user', userId);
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

/** Reads: staff + the key somewhere. */
export const staffRead = (key: string) => [requireStaff, requireAnywhere(key)];

/** Writes: staff + the key somewhere + 60 writes / minute per user. */
export const staffWrite = (key: string) => [
  requireStaff,
  requireAnywhere(key),
  rateLimit('write', 60, 60),
];

/** Panel write guard accepting any one of several keys (the service checks the exact rule). */
export const staffWriteAny = (keys: readonly string[]) => {
  for (const k of keys)
    if (!WAREHOUSE_PERMISSIONS.has(k)) throw new Error(`staffWriteAny: unknown permission "${k}"`);
  const anyOf: preHandlerAsyncHookHandler = async (request) => {
    if (!keys.some((k) => request.access?.holdsAnywhere(k) === true)) throw new ForbiddenError();
  };
  return [requireStaff, anyOf, rateLimit('write', 60, 60)];
};

/** Read guard for an audience: panel = key anywhere; admin = key GLOBALLY. */
export const audRead = (aud: Audience, key: string) =>
  aud === 'admin' ? [requireStaff, requireGlobal(key)] : staffRead(key);

/** Write guard for an audience (+ 60 writes / minute per user). */
export const audWrite = (aud: Audience, key: string) =>
  aud === 'admin'
    ? [requireStaff, requireGlobal(key), rateLimit('write', 60, 60)]
    : staffWrite(key);

/** D-75: write guard accepting any one of several keys (admin: one of them held GLOBALLY). */
export const audWriteAny = (aud: Audience, keys: readonly string[]) => {
  if (aud !== 'admin') return staffWriteAny(keys);
  for (const k of keys)
    if (!WAREHOUSE_PERMISSIONS.has(k)) throw new Error(`audWriteAny: unknown permission "${k}"`);
  const anyOf: preHandlerAsyncHookHandler = async (request) => {
    if (!keys.some((k) => request.access?.isGlobal(k) === true)) throw new ForbiddenError();
  };
  return [requireStaff, anyOf, rateLimit('write', 60, 60)];
};

/** D-75 handheld scans (pick / pack / load): like `audWrite`, 300 scans / minute per user. */
export const audScan = (aud: Audience, key: string) => [
  requireStaff,
  aud === 'admin' ? requireGlobal(key) : requireAnywhere(key),
  rateLimit('scan', 300, 60),
];

/** Any signed-in staff user (the portal shell: `me`). */
export const staffOnly = [requireStaff];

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
  return {
    userId: request.user.id,
    ip: request.ip,
    requestId: request.id,
    access: request.access,
    roles: request.user.roles,
  };
};

// ── D-79 P7 vendor portal (`/vendor/*`: own stock, consignments, expiry, damage) ──────────────

/** Valid, non-revoked access token of a VENDOR (portal) user with FULL scope. */
const requireVendorUser: preHandlerAsyncHookHandler = async function (request, reply) {
  const verify = request.diScope.resolve('tokenVerifier');
  await authenticate(verify).call(this, request, reply);
  const user = request.user;
  if (user?.scope !== 'full') throw new ForbiddenError('Finish MFA enrolment first');
  if (user.userType !== 'VENDOR') throw new ForbiddenError('This route is for vendor portal users');
};

const VENDOR_OF = new WeakMap<FastifyRequest, string>();
const LINKED = new Map<string, { status: string | null; at: number }>();

/**
 * Shared vendor guard (D-79 decision 6): the grant names the vendor (X-Vendor-Id when the user has
 * several). No grant → 403; no vendor master row (advertiser not linked yet) → 403
 * VENDOR_NOT_LINKED; an INACTIVE vendor → 403 VENDOR_INACTIVE. Status cached 30 s per instance.
 */
const resolveVendor =
  (permission: string): preHandlerAsyncHookHandler =>
  async (request) => {
    const user = request.user;
    if (user === null) throw new UnauthorizedError();
    const grants = await request.diScope.resolve('accessClient').grants(user.id);
    const header = request.headers[VENDOR_ID_HEADER];
    const vendorId = resolveVendorScope(
      grants.vendors ?? {},
      permission,
      typeof header === 'string' ? header : undefined,
    );
    let hit = LINKED.get(vendorId);
    if (hit === undefined || Date.now() - hit.at > 30_000) {
      hit = {
        status: await request.diScope.resolve('vendorStockService').vendorStatus(vendorId),
        at: Date.now(),
      };
      if (LINKED.size > 5_000) LINKED.clear();
      LINKED.set(vendorId, hit);
    }
    if (hit.status === null)
      throw new ForbiddenError('Your company is not set up as a FarmX vendor yet', {
        details: { reason: 'VENDOR_NOT_LINKED' },
      });
    if (hit.status === 'INACTIVE')
      throw new ForbiddenError('This vendor account is closed', {
        details: { reason: 'VENDOR_INACTIVE' },
      });
    VENDOR_OF.set(request, vendorId);
  };

/** Vendor reads: VENDOR user + the permission at one vendor. */
export const vendorRead = (permission: string) => [requireVendorUser, resolveVendor(permission)];

/** Vendor writes: the same + 60 writes / minute per user. */
export const vendorWrite = (permission: string) => [
  requireVendorUser,
  resolveVendor(permission),
  rateLimit('vendor-write', 60, 60),
];

/** Any signed-in vendor portal user (shared reference data: the node list). */
export const vendorUser = [requireVendorUser];

export const vendorCallerOf = (request: FastifyRequest) => {
  const vendorId = VENDOR_OF.get(request);
  if (vendorId === undefined || request.user === null)
    throw new Error('vendorCallerOf: route is missing the vendor guard');
  return { userId: request.user.id, vendorId, ip: request.ip, requestId: request.id };
};
