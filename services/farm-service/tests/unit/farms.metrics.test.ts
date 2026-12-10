import { describe, expect, it } from 'vitest';

import { toFarmMetrics } from '../../src/features/farms/farms.metrics.js';

describe('D-76 farm metrics', () => {
  it('totals, new farms vs the month before, 13 months × 4 personas with zeros', () => {
    const m = toFarmMetrics(
      '2026-12',
      { registered: 40, verified: 31 },
      [
        { month: '2026-12', persona: 'POULTRY_FARM', registered: 3, verified: 1 },
        { month: '2026-12', persona: 'BACKYARD', registered: 2, verified: 0 },
        { month: '2026-11', persona: 'HATCHERY', registered: 4, verified: 2 },
      ],
      'now',
    );
    const at = (k: string) => m.metrics.find((x) => x.key === k);
    expect(at('registered')?.value).toBe(40);
    expect(at('verified')?.value).toBe(31);
    expect(at('newFarms')).toMatchObject({ value: 5, previous: 4, changePct: 25 });
    expect(m.byMonth).toHaveLength(52);
    expect(m.byMonth[0]).toEqual({
      month: '2025-12',
      persona: 'POULTRY_FARM',
      registered: 0,
      verified: 0,
    });
    expect(m.byMonth.filter((r) => r.month === '2026-11' && r.persona === 'HATCHERY')).toEqual([
      { month: '2026-11', persona: 'HATCHERY', registered: 4, verified: 2 },
    ]);
  });
});
