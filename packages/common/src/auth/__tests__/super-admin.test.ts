import { describe, expect, it } from 'vitest';

import { isSuperAdmin } from '../super-admin.js';

describe('isSuperAdmin', () => {
  it('is true only when roles hold super_admin', () => {
    expect(isSuperAdmin({ roles: ['super_admin'] })).toBe(true);
    expect(isSuperAdmin(['ops', 'super_admin'])).toBe(true);
    expect(isSuperAdmin({ roles: ['sub_admin', 'warehouse_manager'] })).toBe(false);
    expect(isSuperAdmin({ roles: [] })).toBe(false);
    expect(isSuperAdmin({})).toBe(false);
    expect(isSuperAdmin(null)).toBe(false);
    expect(isSuperAdmin(undefined)).toBe(false);
  });
});
