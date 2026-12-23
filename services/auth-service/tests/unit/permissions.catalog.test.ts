import { describe, expect, it } from 'vitest';

import {
  FINANCE_ROLE_TEMPLATES,
  PERMISSION_CATALOG,
  PERMISSIONS,
  PERMISSION_KEYS,
  VENDOR_ADMIN_PERMISSION,
  VENDOR_ROLE_TEMPLATES,
} from '../../src/features/access/permissions.catalog.js';

const KEY_FORMAT = /^[a-z][a-z_]*\.[a-z][a-z_]*$/;

describe('permission catalog (fixed permissions)', () => {
  it('has unique keys', () => {
    expect(PERMISSION_KEYS.size).toBe(PERMISSIONS.length);
  });

  it('uses <module>.<action> lower snake_case keys', () => {
    for (const permission of PERMISSIONS) expect(permission.key).toMatch(KEY_FORMAT);
  });

  it('has unique module groups and a description on every key', () => {
    const modules = PERMISSION_CATALOG.map((group) => group.module);
    expect(new Set(modules).size).toBe(modules.length);
    for (const permission of PERMISSIONS) expect(permission.description.length).toBeGreaterThan(0);
  });

  it('gives every permission at least one allowed scope', () => {
    for (const permission of PERMISSIONS)
      expect(permission.allowedScopes.length).toBeGreaterThan(0);
  });

  it('marks every non-assignable permission as sensitive and GLOBAL-only', () => {
    for (const permission of PERMISSIONS.filter((p) => !p.assignable)) {
      expect(permission.isSensitive, permission.key).toBe(true);
      expect(permission.allowedScopes, permission.key).toEqual(['GLOBAL']);
    }
  });

  // PRD P8 / BL-03 / BL-16 / §17: Super Administrator is the sole authority for these.
  it.each([
    'inventory.adjust',
    'inventory.quarantine_release',
    'pricing.override',
    'settlements.reverse',
    'roles.create',
    'roles.update',
    'roles.assign',
  ])('reserves %s for super_admin', (key) => {
    const permission = PERMISSIONS.find((p) => p.key === key);
    expect(permission?.assignable).toBe(false);
  });

  it('lets roles request a stock adjustment, at one warehouse too, without the approving key', () => {
    const request = PERMISSIONS.find((p) => p.key === 'inventory.adjust_request');
    expect(request?.assignable).toBe(true);
    expect(request?.allowedScopes).toEqual(['GLOBAL', 'REGION', 'WAREHOUSE']);
  });

  it('keeps sort order unique and stable', () => {
    const orders = PERMISSIONS.map((p) => p.sortOrder);
    expect(new Set(orders).size).toBe(orders.length);
  });

  it('D-79: vendor roles grant only VENDOR-scoped catalog keys; only Vendor Admin manages the team', () => {
    for (const role of VENDOR_ROLE_TEMPLATES)
      for (const key of role.permissions) {
        const permission = PERMISSIONS.find((p) => p.key === key);
        expect(permission?.allowedScopes, key).toEqual(['VENDOR']);
      }
    const admins = VENDOR_ROLE_TEMPLATES.filter((r) =>
      (r.permissions as readonly string[]).includes(VENDOR_ADMIN_PERMISSION),
    );
    expect(admins.map((r) => r.key)).toEqual(['vendor_admin']);
  });

  it('D-84: the CA can only read and download; only the Managing Director role decides on a month', () => {
    const grants = Object.fromEntries(FINANCE_ROLE_TEMPLATES.map((r) => [r.key, r.permissions]));
    expect(grants).toEqual({
      managing_director: ['accounting.view', 'accounting.reopen'],
      chartered_accountant: ['accounting.view', 'accounting.export'],
    });
    for (const key of FINANCE_ROLE_TEMPLATES.flatMap((r) => r.permissions))
      expect(PERMISSION_KEYS.has(key), key).toBe(true);
  });
});
