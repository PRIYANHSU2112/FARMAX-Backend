import { describe, expect, it } from 'vitest';

import { toMatching } from '../../src/features/reservations/reservations.metrics.js';

describe('toMatching (D-76 #12)', () => {
  it('match rate over all nodes, previous period, nodes in id order', () => {
    const r = toMatching(
      { from: '2026-12-01', to: '2026-12-10' },
      [
        { warehouseId: 'b', lines: 10, matched: 9 },
        { warehouseId: 'a', lines: 10, matched: 7 },
      ],
      [],
      '2026-12-10T10:00:00.000Z',
    );
    expect(r.metrics[0]).toMatchObject({
      key: 'matchRate',
      value: 80,
      previous: null,
      changePct: null,
      numerator: 16,
      denominator: 20,
    });
    expect(r.metrics[1]).toMatchObject({ key: 'reservedLines', value: 20, previous: 0 });
    expect(r.byNode).toEqual([
      { warehouseId: 'a', lines: 10, matched: 7, pct: 70 },
      { warehouseId: 'b', lines: 10, matched: 9, pct: 90 },
    ]);
  });
});
