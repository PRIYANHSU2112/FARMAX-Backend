import { describe, expect, it } from 'vitest';

import { toSearchLiquidity } from '../../src/features/search/search.metrics.js';

describe('toSearchLiquidity (D-76 #10, #11)', () => {
  it('shares of customer searches, previous period, stock part not available', () => {
    const r = toSearchLiquidity(
      { from: '2026-12-01', to: '2026-12-10' },
      { searches: 200, filled: 30, zeroResults: 10, zero: [{ query: 'gumboro booster', n: 4 }] },
      { searches: 100, filled: 10, zeroResults: 10, zero: [] },
      '2026-12-10T10:00:00.000Z',
    );
    const m = (k: string) => r.metrics.find((x) => x.key === k);
    expect(m('searchToFill')).toMatchObject({
      value: 15,
      previous: 10,
      changePct: 50,
      numerator: 30,
    });
    expect(m('zeroResults')).toMatchObject({ value: 5, previous: 10, changePct: -50 });
    expect(m('customerSearches')).toMatchObject({ value: 200, previous: 100 });
    expect(m('zeroInStock')).toMatchObject({ available: false, value: null });
    expect(r.zeroTerms).toEqual([{ query: 'gumboro booster', searches: 4 }]);
  });
});
