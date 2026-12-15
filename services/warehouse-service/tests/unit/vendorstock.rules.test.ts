import { describe, expect, it } from 'vitest';

import {
  binState,
  fyQuarter,
  istToday,
  ladderStepOf,
  lineSplit,
  positionOf,
  projectWriteOff,
  storageAccrual,
  tierOf,
} from '../../src/features/vendorstock/vendorstock.rules.js';

describe('D-79 P7 vendor stock rules', () => {
  it('tierOf: % shelf life left, valid through expiry, days without a shelf life', () => {
    const t = { mfg: '2026-01-01', shelfLifeMonths: null, today: '2026-12-15' };
    expect(tierOf({ ...t, expiry: '2026-12-15' }).tier).toBe('RED'); // expiry day still valid
    expect(tierOf({ ...t, expiry: '2026-12-14' }).tier).toBe('EXPIRED');
    expect(tierOf({ mfg: '2026-12-01', shelfLifeMonths: null, today: '2026-12-15', expiry: '2027-12-01' }).tier).toBe('GREEN');
    expect(tierOf({ mfg: '2026-01-01', shelfLifeMonths: null, today: '2026-12-15', expiry: '2027-06-01' }).tier).toBe('AMBER'); // ~31 % left
    expect(tierOf({ expiry: '2027-02-01', mfg: null, shelfLifeMonths: null, today: '2026-12-15' }).tier).toBe('RED'); // 48 days
    expect(tierOf({ expiry: '2027-05-01', mfg: null, shelfLifeMonths: null, today: '2026-12-15' }).tier).toBe('AMBER');
    expect(tierOf({ expiry: null, mfg: null, shelfLifeMonths: 12, today: '2026-12-15' }).tier).toBeNull();
  });

  it('lineSplit: FIFO share by receipt order, settled ⊂ sold, removed ≥ sold', () => {
    // batch received 100 then 50; 120 sold, 90 settled, 130 gone
    const first = lineSplit({ received: 100, before: 0, sold: 120, settled: 90, removed: 130 });
    const second = lineSplit({ received: 50, before: 100, sold: 120, settled: 90, removed: 130 });
    expect(first).toEqual({ sold: 100, settled: 90, unsold: 0, gone: 0 });
    expect(second).toEqual({ sold: 20, settled: 0, unsold: 20, gone: 10 });
    expect(first.unsold + second.unsold).toBe(150 - 130);
  });

  it('positionOf: flagged takes held units, or all unsold when the line is flagged', () => {
    expect(positionOf({ sold: 30, settled: 10, unsold: 20, flaggedAll: false, held: 5 })).toEqual({ settled: 10, soldNotSettled: 20, unsoldInDate: 15, flagged: 5 });
    expect(positionOf({ sold: 0, settled: 0, unsold: 20, flaggedAll: true, held: 0 }).flagged).toBe(20);
  });

  it('projectWriteOff: FEFO demand until each expiry, never negative or above the batch', () => {
    const out = projectWriteOff(
      [
        { key: 'b2', expiry: '2027-02-09', units: 100 }, // 8 weeks
        { key: 'b1', expiry: '2026-12-29', units: 50 }, // 2 weeks
        { key: 'nx', expiry: null, units: 10 },
      ],
      10,
      '2026-12-15',
    );
    expect(out.get('b1')).toBe(30); // 50 - 2 weeks × 10
    expect(out.get('b2')).toBe(70); // 150 cumulative - 80
    expect(out.get('nx')).toBe(0);
    expect(projectWriteOff([{ key: 'a', expiry: '2028-01-01', units: 5 }], 10, '2026-12-15').get('a')).toBe(0);
  });

  it('fyQuarter: Indian FY quarters with their last day', () => {
    expect(fyQuarter('2026-12-15')).toEqual({ label: 'Q3 FY 2026-27', end: '2026-12-31' });
    expect(fyQuarter('2027-02-01')).toEqual({ label: 'Q4 FY 2026-27', end: '2027-03-31' });
    expect(fyQuarter('2026-04-01')).toEqual({ label: 'Q1 FY 2026-27', end: '2026-06-30' });
    expect(fyQuarter('2026-09-30').end).toBe('2026-09-30');
  });

  it('storageAccrual: only after the window + grace, rate × units × days', () => {
    const base = { dueOn: '2026-11-01', graceDays: 15, units: 10, ratePaisePerUnitDay: 50 };
    expect(storageAccrual({ ...base, today: '2026-11-16' })).toBe(0);
    expect(storageAccrual({ ...base, today: '2026-11-21' })).toBe(5 * 10 * 50);
    expect(storageAccrual({ ...base, today: '2026-12-15', ratePaisePerUnitDay: 0 })).toBe(0);
  });

  it('binState + istToday', () => {
    expect(binState({ quarantined: 1, tiers: ['GREEN'] })).toBe('QUARANTINE');
    expect(binState({ quarantined: 0, tiers: ['GREEN', 'EXPIRED'] })).toBe('RED');
    expect(binState({ quarantined: 0, tiers: [null, 'AMBER'] })).toBe('AMBER');
    expect(istToday(Date.parse('2026-12-14T19:00:00Z'))).toBe('2026-12-15'); // 00:30 IST
  });
});

describe('ladderStepOf (D-79 P8)', () => {
  const tiers = [
    { tier: 1, daysToExpiry: 90, discountPct: 10 },
    { tier: 2, daysToExpiry: 60, discountPct: 20 },
    { tier: 3, daysToExpiry: 30, discountPct: 35 },
  ];
  it('takes the deepest tier reached', () => {
    expect(ladderStepOf(120, tiers)).toBeNull();
    expect(ladderStepOf(90, tiers)).toEqual({ step: 1, discountPct: 10 });
    expect(ladderStepOf(45, tiers)).toEqual({ step: 2, discountPct: 20 });
    expect(ladderStepOf(0, tiers)).toEqual({ step: 3, discountPct: 35 });
  });
  it('is blank for expired or undated stock', () => {
    expect(ladderStepOf(-1, tiers)).toBeNull();
    expect(ladderStepOf(null, tiers)).toBeNull();
  });
});
