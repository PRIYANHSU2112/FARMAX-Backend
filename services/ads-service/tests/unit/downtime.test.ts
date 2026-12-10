import { describe, expect, it } from 'vitest';

import {
  cancelShare,
  downtime,
  istMidnight,
} from '../../src/features/bookings/bookings.downtime.js';

const at = (hhmm: string) => new Date(`2026-12-21T${hhmm}:00+05:30`);
const day = { from: istMidnight('2026-12-21'), to: istMidnight('2026-12-22') };

describe('downtime of one IST day', () => {
  it('replays cause changes; two causes count once in total', () => {
    const d = downtime(
      [],
      [
        { at: at('06:00'), causes: ['STOCK_OUT'] },
        { at: at('08:00'), causes: ['STOCK_OUT', 'ADMIN'] },
        { at: at('09:00'), causes: ['ADMIN'] },
        { at: at('10:00'), causes: [] },
      ],
      day.from,
      day.to,
    );
    expect(d).toEqual({ total: 240, platform: 60, byCause: { STOCK_OUT: 180, ADMIN: 120 } });
  });

  it('starts from the set in force at midnight and runs to the end of the day', () => {
    const d = downtime(['PLACEMENT'], [{ at: at('12:30'), causes: [] }], day.from, day.to);
    expect(d).toEqual({ total: 750, platform: 750, byCause: { PLACEMENT: 750 } });
    expect(downtime(['RECALL'], [], day.from, day.to).total).toBe(1440);
  });

  it('ignores changes after the window', () => {
    const d = downtime(
      [],
      [{ at: istMidnight('2026-12-22'), causes: ['ADMIN'] }],
      day.from,
      day.to,
    );
    expect(d.total).toBe(0);
  });
});

describe('vendor cancellation tiers (rule 19)', () => {
  const start = istMidnight('2026-12-28');
  it('90 % from 7 days, 50 % from 48 h, nothing later or once live', () => {
    expect(cancelShare(start, istMidnight('2026-12-21'), false)).toEqual({
      tier: 'EARLY',
      percent: 90,
    });
    expect(cancelShare(start, new Date('2026-12-21T00:00:01+05:30'), false).percent).toBe(50);
    expect(cancelShare(start, istMidnight('2026-12-26'), false).percent).toBe(50);
    expect(cancelShare(start, new Date('2026-12-26T00:00:01+05:30'), false).percent).toBe(0);
    expect(cancelShare(start, istMidnight('2026-12-01'), true)).toEqual({
      tier: 'NONE',
      percent: 0,
    });
  });
});
