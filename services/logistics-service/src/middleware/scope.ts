import { ForbiddenError, NotFoundError } from '@farmx/common/errors';

import type { Caller } from './guards.js';

/**
 * Prisma `where` fragment limiting rows to the warehouses where the caller holds `key`. Rows of the
 * shared pool (`warehouseId` null) are GLOBAL only, so a scoped caller never sees them.
 */
export const warehouseWhere = (caller: Caller, key: string): { warehouseId?: { in: string[] } } => {
  const scope = caller.access.scope(key);
  return scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } };
};

/** Lists: the requested warehouse must be in scope (403), else the caller's scope applies. */
export const listWhere = (
  caller: Caller,
  key: string,
  warehouseId: string | undefined,
): { warehouseId?: string | { in: string[] } } => {
  if (warehouseId === undefined) return warehouseWhere(caller, key);
  if (!caller.access.can(key, warehouseId)) throw new ForbiddenError();
  return { warehouseId };
};

/**
 * A row bound to a home warehouse (null = pool → GLOBAL only): not visible with `drivers.view`
 * → 404 `resource` (existence is not revealed); visible without `key` → 403.
 */
export const requireAt = (
  caller: Caller,
  key: string,
  warehouseId: string | null,
  resource: string,
): void => {
  const can = (k: string) =>
    warehouseId === null ? caller.access.isGlobal(k) : caller.access.can(k, warehouseId);
  if (!can('drivers.view')) throw new NotFoundError(resource);
  if (!can(key)) throw new ForbiddenError();
};
