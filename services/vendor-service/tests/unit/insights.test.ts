import { describe, expect, it } from 'vitest';

import {
  MIN_FARMS,
  addMonths,
  cell,
  companyDomain,
  confidenceOf,
  disallowedRecipients,
  mondayOf,
  nextRunAt,
  periodOf,
  seasonalIndex,
  seasonalNaive,
  weeklySeries,
  weeksOfCover,
} from '../../src/features/insights/insights.rules.js';

describe('D-79 P10 insights rules', () => {
  it('weeks start on Monday and months roll over the year', () => {
    expect(mondayOf('2026-12-15')).toBe('2026-12-14'); // Tuesday
    expect(mondayOf('2026-12-14')).toBe('2026-12-14');
    expect(mondayOf('2026-12-20')).toBe('2026-12-14'); // Sunday
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2026-01', -1)).toBe('2025-12');
  });

  it('weekly series fills gaps with zeros and leaves out the current (partial) week', () => {
    const s = weeklySeries(
      [
        { weekStart: '2026-11-23', qty: 5 },
        { weekStart: '2026-12-07', qty: 3 },
        { weekStart: '2026-12-14', qty: 9 },
      ],
      '2026-12-14',
    );
    expect(s).toEqual({ start: '2026-11-23', values: [5, 0, 3] });
    expect(weeklySeries([], '2026-12-14')).toEqual({ start: null, values: [] });
    // a fixed start pads before the first sale
    expect(weeklySeries([{ weekStart: '2026-12-07', qty: 2 }], '2026-12-14', '2026-11-30').values).toEqual([0, 2]);
  });

  it('confidence bands by weeks of history', () => {
    expect(confidenceOf(10)).toBe('LOW');
    expect(confidenceOf(52)).toBe('MEDIUM');
    expect(confidenceOf(104)).toBe('HIGH');
  });

  it('seasonal-naive needs 52 weeks; forecast = same week last year', () => {
    expect(seasonalNaive(Array.from({ length: 51 }, () => 1))).toBeNull();
    const year = Array.from({ length: 52 }, (_, i) => i);
    const f = seasonalNaive(year, 4);
    expect(f?.ahead).toEqual([0, 1, 2, 3]);
    expect(f?.low).toEqual([null, null, null, null]); // no past errors yet → no band
    expect(f?.accuracyPct).toBeNull();
  });

  it('80% band and accuracy come from last year’s errors', () => {
    // two years; the second year sells exactly 10 more each week
    const first = Array.from({ length: 52 }, () => 100);
    const second = Array.from({ length: 52 }, () => 110);
    const f = seasonalNaive([...first, ...second], 2);
    // next weeks repeat the same weeks a year back (110); every past error was +10
    expect(f?.ahead).toEqual([110, 110]);
    expect(f?.low).toEqual([120, 120]);
    expect(f?.high).toEqual([120, 120]);
    // last 13 weeks: |110 − 100| / 110 each → 1 − 0.0909 → 91
    expect(f?.accuracyPct).toBe(91);
  });

  it('weeks of cover = stock ÷ expected weekly units; null when nothing is expected or stock unknown', () => {
    expect(weeksOfCover(100, [10, 10, 30, 30])).toBe(5);
    expect(weeksOfCover(100, [0, 0, 0, 0])).toBeNull();
    expect(weeksOfCover(null, [10])).toBeNull();
  });

  it('territory cells under 25 farms are hidden', () => {
    expect(MIN_FARMS).toBe(25);
    expect(cell(400, 24)).toBeNull();
    expect(cell(400, 25)).toBe(400);
  });

  it('seasonal index needs 12 complete months and averages calendar months', () => {
    const rows = Array.from({ length: 11 }, (_, i) => ({ month: addMonths('2025-12', i), qty: 10 }));
    expect(seasonalIndex(rows, '2026-11')).toBeNull();
    const year = Array.from({ length: 12 }, (_, i) => ({ month: addMonths('2025-12', i), qty: i === 0 ? 30 : 10 })); // Dec high
    const idx = seasonalIndex(year, '2026-12');
    expect(idx).toHaveLength(12);
    const mean = (30 + 11 * 10) / 12;
    expect(idx?.find((m) => m.month === 'Dec')?.index).toBe(Math.round((100 * 30) / mean));
    expect(idx?.find((m) => m.month === 'Jun')?.index).toBe(Math.round((100 * 10) / mean));
    // the current month is partial and ignored
    expect(seasonalIndex([...year, { month: '2026-12', qty: 9999 }], '2026-12')).toEqual(idx);
  });

  it('schedules run at 07:00 IST: daily, Monday, the 1st', () => {
    const now = new Date('2026-12-15T05:00:00+05:30'); // Tue 05:00 IST
    expect(nextRunAt('DAILY', now).toISOString()).toBe(new Date('2026-12-15T07:00:00+05:30').toISOString());
    expect(nextRunAt('DAILY', new Date('2026-12-15T08:00:00+05:30')).toISOString()).toBe(new Date('2026-12-16T07:00:00+05:30').toISOString());
    expect(nextRunAt('WEEKLY', now).toISOString()).toBe(new Date('2026-12-21T07:00:00+05:30').toISOString());
    expect(nextRunAt('MONTHLY', now).toISOString()).toBe(new Date('2027-01-01T07:00:00+05:30').toISOString());
  });

  it('report periods: previous month, last day / week, last 30 days incl. today', () => {
    expect(periodOf('MONTHLY', '2026-12-15')).toEqual({ from: '2026-11-01', to: '2026-12-01', month: '2026-11' });
    expect(periodOf('DAILY', '2026-12-15')).toMatchObject({ from: '2026-12-14', to: '2026-12-15' });
    expect(periodOf('WEEKLY', '2026-12-15')).toMatchObject({ from: '2026-12-08', to: '2026-12-15' });
    expect(periodOf('ON_DEMAND', '2026-12-15')).toMatchObject({ from: '2026-11-16', to: '2026-12-16' });
  });

  it('recipients: portal users or the company domain, never a free-mail domain', () => {
    expect(companyDomain('accounts@zoetis.co.in')).toBe('zoetis.co.in');
    expect(companyDomain('owner@gmail.com')).toBeNull();
    expect(companyDomain(null)).toBeNull();
    const members = new Set(['ravi@gmail.com']);
    expect(disallowedRecipients(['Ravi@gmail.com', 'ops@zoetis.co.in', 'x@other.com'], members, 'zoetis.co.in')).toEqual(['x@other.com']);
    expect(disallowedRecipients(['someone@gmail.com'], members, null)).toEqual(['someone@gmail.com']);
  });
});
