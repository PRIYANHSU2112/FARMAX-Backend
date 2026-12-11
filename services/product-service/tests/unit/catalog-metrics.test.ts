import { describe, expect, it } from 'vitest';

import { toCatalogue } from '../../src/features/products/products.metrics.js';

const range = { from: '2026-12-01', to: '2026-12-10' };
const counts = { skus: 300, brands: 40, skusBefore: 250, brandsBefore: 40 };
const asOf = '2026-12-10T10:00:00.000Z';

describe('toCatalogue (D-76 #16, #22)', () => {
  it('growth from SKUs listed before the range, % of target, hours to 1 decimal', () => {
    const r = toCatalogue(
      range,
      counts,
      { approvals: 4, p50: 20.04, p90: 61.26 },
      { approvals: 2, p50: 25, p90: null },
      { skuTarget: 1200, brandTarget: null, version: 2, updatedAt: new Date(asOf) },
      asOf,
    );
    const m = (k: string) => r.metrics.find((x) => x.key === k);
    expect(m('activeSkus')).toMatchObject({
      value: 300,
      previous: 250,
      changePct: 20,
      target: 1200,
    });
    expect(m('activeBrands')).toMatchObject({ value: 40, previous: 40, changePct: 0 });
    expect(m('activeBrands')).not.toHaveProperty('target');
    expect(m('skuTargetPct')?.value).toBe(25);
    expect(m('brandTargetPct')?.value).toBeNull();
    expect(m('verificationP50')).toMatchObject({ value: 20, previous: 25, changePct: -20 });
    expect(m('verificationP90')).toMatchObject({ value: 61.3, previous: null });
    expect(m('approvals')).toMatchObject({ value: 4, previous: 2 });
    expect(r.targets).toEqual({ skuTarget: 1200, brandTarget: null, version: 2, updatedAt: asOf });
  });
});
