import { describe, expect, it } from 'vitest';

import {
  changePct,
  istMonthRange,
  kpiMetric,
  kpiState,
  monthQuery,
  pct,
  shiftMonth,
  unavailable,
} from '../index.js';

describe('kpiState', () => {
  it('leaf at target, maize up to 5 points short, danger below', () => {
    expect(kpiState('K1', 99)).toBe('LEAF');
    expect(kpiState('K1', 100)).toBe('LEAF');
    expect(kpiState('K1', 98.9)).toBe('MAIZE');
    expect(kpiState('K1', 94)).toBe('MAIZE');
    expect(kpiState('K1', 93.9)).toBe('DANGER');
    expect(kpiState('K3', 95)).toBe('MAIZE');
    expect(kpiState('K3', 94.9)).toBe('DANGER');
  });

  it('K5 is leaf only at zero; no value is NO_DATA', () => {
    expect(kpiState('K5', 0)).toBe('LEAF');
    expect(kpiState('K5', 1)).toBe('DANGER');
    expect(kpiState('K6', null)).toBe('NO_DATA');
    expect(kpiState('K6', Number.NaN)).toBe('NO_DATA');
  });
});

describe('pct / changePct / kpiMetric', () => {
  it('rounds to one decimal and refuses a zero base', () => {
    expect(pct(2, 3)).toBe(66.7);
    expect(pct(0, 0)).toBeNull();
    expect(changePct(150, 100)).toBe(50);
    expect(changePct(50, -100)).toBe(150);
    expect(changePct(5, 0)).toBeNull();
    expect(changePct(null, 5)).toBeNull();
  });

  it('builds a KPI with target and state from its counts', () => {
    expect(kpiMetric('k1', 'K1', 989, 1000)).toMatchObject({
      value: 98.9,
      target: 99,
      state: 'MAIZE',
      numerator: 989,
      denominator: 1000,
      available: true,
    });
    expect(kpiMetric('k1', 'K1', 0, 0).state).toBe('NO_DATA');
    expect(unavailable('x', 'INR', 'waits')).toMatchObject({ value: null, available: false });
  });
});

describe('months', () => {
  it('shifts across years and maps to India instants', () => {
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2026-03', -12)).toBe('2025-03');
    const r = istMonthRange('2026-11');
    expect(r.gte.toISOString()).toBe('2026-10-31T18:30:00.000Z');
    expect(r.lt.toISOString()).toBe('2026-11-30T18:30:00.000Z');
  });

  it('accepts an optional past month only', () => {
    const check = (value: object) => monthQuery().validate(value).error?.message;
    expect(check({})).toBeUndefined();
    expect(check({ month: '2026-13' })).toContain('must be a month');
    expect(check({ month: '2999-01' })).toContain('must not be in the future');
    expect(check({ month: '2001-01' })).toContain('at most 24 months back');
  });
});
