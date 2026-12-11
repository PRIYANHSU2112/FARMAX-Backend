import { ConflictError, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import { toPage } from '@farmx/database';

import { UpstreamRefusal } from '../../adapters/internal-http.js';
import type { VendorFacts, WarehouseClient } from '../../adapters/warehouse-client.js';
import type { Caller } from '../../middleware/guards.js';
import type { Actor } from '../audit/index.js';

/** A row as JSON: BigInt paise → number (₹1 crore = 1e9 paise, far below 2^53). */
export type Plain<T> = { [K in keyof T]: T[K] extends bigint ? number : T[K] extends bigint | null ? number | null : T[K] };

export const plain = <T extends object>(row: T): Plain<T> =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v])) as Plain<T>;

export const pageOf = <T extends { id: string }>(rows: readonly T[], limit: number) => {
  const p = toPage(rows, limit);
  return { ...p, items: p.items.map(plain) };
};

export const actorOf = (c: Caller): Actor => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });

export const conflict = (reason: string, message: string, extra: object = {}): ConflictError =>
  new ConflictError(message, { details: { reason, ...extra } });

export const samePerson = (message: string): ForbiddenError => new ForbiddenError(message, { details: { reason: 'SAME_PERSON' } });

/** The locked row at the version the caller read, else 404 / 409 VERSION_CONFLICT. */
export const atVersion = <T extends { version: number }>(row: T | null, expected: number, what: string): T => {
  if (row === null) throw new NotFoundError(what);
  if (row.version !== expected) throw conflict('VERSION_CONFLICT', 'Changed by someone else; reload and try again', { currentVersion: row.version });
  return row;
};

export const inStatus = <T extends { status: string }>(row: T, allowed: readonly string[]): T => {
  if (!allowed.includes(row.status)) throw conflict('BAD_STATUS', `Not allowed while ${row.status}`, { status: row.status });
  return row;
};

export const found = <T>(row: T | null, what: string): T => {
  if (row === null) throw new NotFoundError(what);
  return row;
};

/** The vendor must exist in the warehouse vendor master (404 otherwise). */
export const assertVendor = async (client: WarehouseClient, vendorId: string): Promise<VendorFacts> => {
  try {
    return await client.vendor(vendorId);
  } catch (err) {
    if (err instanceof UpstreamRefusal && err.status === 404) throw new NotFoundError('Vendor');
    throw err;
  }
};
