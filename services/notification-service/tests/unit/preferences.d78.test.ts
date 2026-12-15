import { describe, expect, it } from 'vitest';

import { alertCategory } from '../../src/features/events/events.warehouse.js';
import { PreferencesService } from '../../src/features/preferences/preferences.service.js';

/** D-78 C55: warehouse categories (staff only) and the alert-type mapping. */
const svc = () => {
  const saved: unknown[] = [];
  const repo = {
    findForUser: () => Promise.resolve([]),
    upsert: (_u: string, c: unknown) => (saved.push(c), Promise.resolve()),
  };
  return { saved, s: new PreferencesService({ preferencesRepository: repo } as never) };
};

describe('D-78 warehouse notification categories', () => {
  it('maps alert types to categories, unknown → SYSTEM', () => {
    expect(alertCategory('LOW_STOCK')).toBe('STOCK');
    expect(alertCategory('GATE_BLOCKED')).toBe('DISPATCH');
    expect(alertCategory('COUNT_DUE')).toBe('ADJUSTMENT');
    expect(alertCategory('MAINTENANCE_DUE')).toBe('SYSTEM');
  });

  it('lists warehouse categories (default on) for staff only', async () => {
    const { s } = svc();
    const staff = (await s.getForUser('u', true)).map((r) => r.category);
    const farmer = (await s.getForUser('u')).map((r) => r.category);
    expect(staff).toEqual(
      expect.arrayContaining([
        'STOCK',
        'TRANSFER',
        'RECEIVING',
        'DISPATCH',
        'ADJUSTMENT',
        'SYSTEM',
      ]),
    );
    expect(farmer).not.toContain('STOCK');
    expect((await s.getForUser('u', true)).find((r) => r.category === 'STOCK')).toMatchObject({
      push: true,
      email: true,
      sms: true,
    });
  });

  it('refuses warehouse categories from non-staff', async () => {
    const { s, saved } = svc();
    await expect(
      s.update('u', [{ category: 'STOCK', channel: 'PUSH', enabled: false }]),
    ).rejects.toThrow();
    expect(saved).toHaveLength(0);
    await s.update('u', [{ category: 'STOCK', channel: 'PUSH', enabled: false }], true);
    expect(saved).toHaveLength(1);
  });
});
