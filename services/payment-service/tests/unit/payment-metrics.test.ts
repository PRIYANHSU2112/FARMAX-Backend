import { describe, expect, it } from 'vitest';

import { toRails } from '../../src/features/payments/payments.metrics.js';

describe('toRails (D-76 #49)', () => {
  it('success per rail and overall, previous period, limit failures, busiest rail first', () => {
    const r = toRails(
      { from: '2026-12-01', to: '2026-12-10' },
      [
        { method: 'card', ok: 9, failed: 1, limitFailures: 0 },
        { method: 'upi', ok: 18, failed: 2, limitFailures: 2 },
      ],
      [{ method: 'upi', ok: 8, failed: 2, limitFailures: 1 }],
      '2026-12-10T10:00:00.000Z',
    );
    const m = (k: string) => r.metrics.find((x) => x.key === k);
    expect(m('paymentSuccess')).toMatchObject({
      value: 90,
      previous: 80,
      numerator: 27,
      denominator: 30,
    });
    expect(m('upiSuccess')).toMatchObject({ value: 90, previous: 80, changePct: 12.5 });
    expect(m('cardSuccess')).toMatchObject({ value: 90, previous: null });
    expect(m('netbankingSuccess')?.value).toBeNull();
    expect(m('upiLimitFailures')).toMatchObject({ value: 2, previous: 1 });
    expect(r.byRail.map((x) => [x.method, x.attempts, x.pct])).toEqual([
      ['upi', 20, 90],
      ['card', 10, 90],
    ]);
    expect(r.previous).toEqual({ from: '2026-11-21', to: '2026-11-30' });
  });
});
