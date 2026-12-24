import { describe, expect, it } from 'vitest';

import {
  nextRunAt,
  periodBefore,
  previousRange,
  ratio,
} from '../../src/features/reports/reports.metrics.js';

describe('report maths', () => {
  it('ratio rounds and returns null on zero', () => {
    expect(ratio(4412, 142380)).toBe(0.031);
    expect(ratio(1, 0)).toBeNull();
    expect(ratio(1460000n, 202800n, 2)).toBe(7.2);
  });

  it('previous range has the same length just before', () => {
    expect(previousRange('2026-10-01', '2026-10-31')).toEqual({
      from: '2026-08-31',
      to: '2026-09-30',
    });
  });

  it('weekly runs on Mondays 07:00 IST and reports the last Mon–Sun', () => {
    // Wednesday 2026-12-09 10:00 IST → Monday 2026-12-14 07:00 IST.
    const next = nextRunAt('WEEKLY', new Date('2026-12-09T10:00:00+05:30'));
    expect(next.toISOString()).toBe('2026-12-14T01:30:00.000Z');
    // Monday 06:00 IST → that same Monday 07:00.
    expect(nextRunAt('WEEKLY', new Date('2026-12-14T06:00:00+05:30')).toISOString()).toBe(
      '2026-12-14T01:30:00.000Z',
    );
    expect(periodBefore('WEEKLY', next)).toEqual({ from: '2026-12-07', to: '2026-12-13' });
  });

  it('monthly runs on the 1st 07:00 IST (December rolls the year) and reports last month', () => {
    const next = nextRunAt('MONTHLY', new Date('2026-12-09T10:00:00+05:30'));
    expect(next.toISOString()).toBe('2027-01-01T01:30:00.000Z');
    expect(periodBefore('MONTHLY', next)).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });
});
