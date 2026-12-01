import { describe, expect, it } from 'vitest';

import { ageOn, buildTrend, dateProblem, deltaOf } from '../../src/features/flocks/flocks.rules.js';

describe('deltaOf', () => {
  it('stores losses and transfers out as negative, transfers in as positive', () => {
    expect(deltaOf({ type: 'MORTALITY', effectiveDate: '2026-10-01', count: 38 })).toBe(-38);
    expect(deltaOf({ type: 'MORTALITY', effectiveDate: '2026-10-01', count: 0 })).toBe(-0);
    expect(deltaOf({ type: 'CULL', effectiveDate: '2026-10-01', count: 5 })).toBe(-5);
    expect(deltaOf({ type: 'SALE', effectiveDate: '2026-10-01', count: 100 })).toBe(-100);
    expect(deltaOf({ type: 'TRANSFER_OUT', effectiveDate: '2026-10-01', count: 7 })).toBe(-7);
    expect(deltaOf({ type: 'TRANSFER_IN', effectiveDate: '2026-10-01', count: 7 })).toBe(7);
  });

  it('keeps the signed delta of a correction', () => {
    const base = {
      type: 'CORRECTION',
      effectiveDate: '2026-10-01',
      correctsType: 'MORTALITY',
    } as const;
    expect(deltaOf({ ...base, delta: 8, reason: 'counted twice' })).toBe(8);
    expect(deltaOf({ ...base, delta: -3, reason: 'missed 3 birds' })).toBe(-3);
  });
});

describe('ageOn', () => {
  it('adds the days since placement to the age at placement (week 1 = days 0–6)', () => {
    expect(ageOn('2026-09-13', 0, '2026-10-01')).toEqual({ ageDays: 18, ageWeek: 3 });
    expect(ageOn('2026-02-12', 126, '2026-10-01')).toEqual({ ageDays: 357, ageWeek: 52 });
    expect(ageOn('2026-10-01', 0, '2026-10-01')).toEqual({ ageDays: 0, ageWeek: 1 });
  });
});

describe('dateProblem', () => {
  it('accepts placedOn..today and rejects anything else', () => {
    expect(dateProblem('2026-10-01', '2026-09-01', '2026-10-01')).toBeNull();
    expect(dateProblem('2026-09-01', '2026-09-01', '2026-10-01')).toBeNull();
    expect(dateProblem('2026-10-02', '2026-09-01', '2026-10-01')).toMatch(/future/);
    expect(dateProblem('2026-08-31', '2026-09-01', '2026-10-01')).toMatch(/before/);
  });
});

describe('buildTrend', () => {
  it('computes deaths, mortality % (start of day) and hen-day % (count as of the date)', () => {
    const t = buildTrend({
      from: '2026-09-29',
      to: '2026-10-01',
      initialStrength: 15_300,
      deltaBefore: -100,
      days: [
        { date: '2026-09-29', delta: -8, deaths: 8, mortalityLogged: true },
        { date: '2026-09-30', delta: -20, deaths: 20, mortalityLogged: true },
        { date: '2026-10-01', delta: -38, deaths: 38, mortalityLogged: true },
      ],
      eggs: new Map([
        ['2026-09-29', 13_831],
        ['2026-10-01', 13_040],
      ]),
    });
    expect(t.days.map((d) => d.birdsAtDayEnd)).toEqual([15_192, 15_172, 15_134]);
    expect(t.days[2]?.mortalityPct).toBe(0.25); // 38 / 15,172
    expect(t.days[0]?.henDayPct).toBe(91); // 13,831 / 15,192
    expect(t.days[1]?.eggs).toBeNull();
    expect(t.days[2]?.henDayPct).toBe(86.2); // 13,040 / 15,134
    expect(t.summary.mortality.latestPct).toBe(0.25);
    expect(t.summary.mortality.direction).toBe('UP');
    expect(t.summary.henDay).toEqual({ first: 91, last: 86.2, delta: -4.8 });
  });

  it('shows a MORTALITY correction on the day it corrects', () => {
    const t = buildTrend({
      from: '2026-10-01',
      to: '2026-10-01',
      initialStrength: 1000,
      deltaBefore: 0,
      // 38 logged, then corrected by +8 → 30 deaths that day.
      days: [{ date: '2026-10-01', delta: -30, deaths: 30, mortalityLogged: true }],
      eggs: new Map(),
    });
    expect(t.days[0]?.deaths).toBe(30);
    expect(t.days[0]?.birdsAtDayEnd).toBe(970);
  });

  it('leaves unlogged days null and never divides by zero birds', () => {
    const t = buildTrend({
      from: '2026-10-01',
      to: '2026-10-02',
      initialStrength: 10,
      deltaBefore: -10,
      days: [],
      eggs: new Map([['2026-10-02', 0]]),
    });
    expect(t.days.map((d) => d.deaths)).toEqual([null, null]);
    expect(t.days[1]?.henDayPct).toBeNull();
    expect(t.summary).toEqual({
      mortality: { latestPct: null, averagePct: null, direction: null },
      henDay: null,
    });
  });
});
