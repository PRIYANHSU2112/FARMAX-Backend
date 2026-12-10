import { describe, expect, it } from 'vitest';

import { median, toSupportMetrics } from '../../src/features/tickets/tickets.metrics.js';

describe('D-76 support load', () => {
  it('median: odd, even, empty', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it('per 100 orders from customer tickets; hours from business minutes; no orders = blank', () => {
    const m = toSupportMetrics({ from: 'a', to: 'b' }, 9, 6, 200, [30, 90, 120], [600], 'now');
    const at = (k: string) => m.metrics.find((x) => x.key === k)?.value;
    expect(at('tickets')).toBe(9);
    expect(at('perHundredOrders')).toBe(3);
    expect(at('firstResponseHours')).toBe(1.5);
    expect(at('resolutionHours')).toBe(10);
    const none = toSupportMetrics({ from: 'a', to: 'b' }, 0, 0, null, [], [], 'now');
    expect(none.metrics.find((x) => x.key === 'perHundredOrders')?.value).toBeNull();
    expect(none.metrics.find((x) => x.key === 'firstResponseHours')?.value).toBeNull();
  });
});
