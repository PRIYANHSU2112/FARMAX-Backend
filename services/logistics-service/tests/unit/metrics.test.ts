import { describe, expect, it } from 'vitest';

import { toColdChain } from '../../src/features/metrics/metrics.service.js';

describe('D-76 cold chain', () => {
  it('in range = all readings compliant; excursions per cold delivery; nodes split', () => {
    const r = toColdChain(
      { from: '2026-12-01', to: '2026-12-02' },
      [
        { warehouseId: 'b', readings: 2, excursions: 0, incomplete: 0 },
        { warehouseId: 'a', readings: 3, excursions: 2, incomplete: 0 },
        { warehouseId: 'a', readings: 1, excursions: 0, incomplete: 1 },
      ],
      [],
      'now',
    );
    const m = (k: string) => r.metrics.find((x) => x.key === k);
    expect(m('inRange')).toMatchObject({
      value: 33.3,
      numerator: 1,
      denominator: 3,
      previous: null,
    });
    expect(m('excursionsPerShipment')?.value).toBe(0.67);
    expect(m('dataIncomplete')?.value).toBe(1);
    expect(r.byNode).toEqual([
      { warehouseId: 'a', coldDeliveries: 2, inRangePct: 0, excursionsPerShipment: 1 },
      { warehouseId: 'b', coldDeliveries: 1, inRangePct: 100, excursionsPerShipment: 0 },
    ]);
  });
});
