import { describe, expect, it } from 'vitest';

import { istRange, statsQuery, sumCounts, toCounts } from '../index.js';

const check = (value: object) => statsQuery().validate(value).error?.message;

describe('statsQuery', () => {
  it('needs both days', () => {
    expect(check({})).toContain('"from" is required');
    expect(check({ from: '2026-11-01' })).toContain('"to" is required');
    expect(check({ from: '2026-11-01', to: '2026-11-30' })).toBeUndefined();
    expect(check({ from: '2026-11-01', to: '2026-11-01' })).toBeUndefined();
  });

  it('refuses bad days, the wrong order and more than 92 days', () => {
    expect(check({ from: '2026-02-30', to: '2026-03-01' })).toContain('must be a date');
    expect(check({ from: '01-11-2026', to: '2026-11-30' })).toContain('must be a date');
    expect(check({ from: '2026-11-02', to: '2026-11-01' })).toContain('must not be before');
    expect(check({ from: '2026-01-01', to: '2026-04-03' })).toBeUndefined(); // 92 days
    expect(check({ from: '2026-01-01', to: '2026-04-04' })).toContain('at most 92 days');
  });
});

describe('istRange', () => {
  it('covers whole India days, end exclusive', () => {
    const r = istRange({ from: '2026-11-01', to: '2026-11-02' });
    expect(r.gte.toISOString()).toBe('2026-10-31T18:30:00.000Z');
    expect(r.lt.toISOString()).toBe('2026-11-02T18:30:00.000Z');
  });
});

describe('counts', () => {
  it('builds a map and a total', () => {
    const rows = [
      { key: 'A', count: 2 },
      { key: 'B', count: 1 },
      { key: 'A', count: 3 },
      { key: null, count: 9 },
    ];
    expect(toCounts(rows)).toEqual({ A: 5, B: 1 });
    expect(sumCounts(rows)).toBe(15);
  });
});
