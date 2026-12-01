import { describe, expect, it } from 'vitest';

import { roundPacks, withinCap } from '../../src/features/dispensing/dispensing.rules.js';
import { courseState } from '../../src/features/withdrawals/withdrawals.rules.js';

describe('roundPacks (C-19c pack rounding)', () => {
  const kg1 = { variantId: 'kg1', packSize: 1 };
  const g500 = { variantId: 'g500', packSize: 0.5 };
  const kg5 = { variantId: 'kg5', packSize: 5 };

  it('12.16 kg with 1 kg packs → 13 packs, 0.84 kg over (Figma)', () => {
    const r = roundPacks(12.16, [kg1], 12.16 + 1);
    expect(r).toMatchObject({
      packs: 13,
      total: 13,
      overage: 0.84,
      lines: [{ variantId: 'kg1', packs: 13 }],
    });
  });

  it('fewest packs first, then least overage', () => {
    // 4.75 kg: 1 × 5 kg (0.25 over, 1 pack) beats 5 × 1 kg and 10 × 500 g.
    expect(roundPacks(4.75, [kg1, g500, kg5], 4.75 + 0.5)?.lines).toEqual([
      { variantId: 'kg5', packs: 1, packSize: 5 },
    ]);
  });

  it('never exceeds the cap (prescribed + one smallest pack)', () => {
    // 6 kg: 2 × 5 kg = 10 kg > 6.5 cap → 6 × 1 kg.
    expect(roundPacks(6, [kg5, kg1, g500], 6.5)?.lines).toEqual([
      { variantId: 'kg1', packs: 6, packSize: 1 },
    ]);
    expect(roundPacks(6, [kg5], 6.5)).toBeNull();
  });

  it('one pack size per line; nothing needed or no options → null', () => {
    expect(roundPacks(1.2, [kg1, g500], 1.7)?.lines).toHaveLength(1);
    expect(roundPacks(0, [kg1], 1)).toBeNull();
    expect(roundPacks(1, [], 2)).toBeNull();
  });
});

describe('withinCap (checkout cap #10)', () => {
  it('dispensed + reserved + requested ≤ prescribed + smallest pack', () => {
    expect(
      withinCap({
        prescribedQty: 12.16,
        smallestPack: 1,
        dispensed: 0,
        reserved: 0,
        requested: 13,
      }),
    ).toEqual({
      ok: true,
      cap: 13.16,
      remaining: 13.16,
    });
    expect(
      withinCap({ prescribedQty: 12.16, smallestPack: 1, dispensed: 10, reserved: 3, requested: 1 })
        .ok,
    ).toBe(false);
    expect(
      withinCap({ prescribedQty: 2, smallestPack: 0.5, dispensed: 1.5, reserved: 0, requested: 1 })
        .remaining,
    ).toBe(1);
  });
});

describe('courseState (C-20b withdrawal)', () => {
  const base = {
    plannedStart: '2026-11-20',
    startedOn: null,
    durationDays: 5,
    eggDays: 5,
    meatDays: 8,
    doseDates: [],
    cleared: false,
  };

  it('planned course: last dose = start + duration − 1; safe = last dose + days', () => {
    const s = courseState(base, '2026-11-22');
    expect(s).toMatchObject({
      status: 'IN_WITHDRAWAL',
      courseDay: { n: 3, of: 5 },
      plannedLastDose: '2026-11-24',
      lastDoseOn: '2026-11-24',
      eggSafeOn: '2026-11-29',
      meatSafeOn: '2026-12-02',
      eggDaysRemaining: 7,
      meatDaysRemaining: 10,
    });
  });

  it('a missed dose moves the safe dates (last logged + doses still owed)', () => {
    const s = courseState(
      { ...base, startedOn: '2026-11-20', doseDates: ['2026-11-20', '2026-11-21', '2026-11-23'] },
      '2026-11-23',
    );
    expect(s.lastDoseOn).toBe('2026-11-25');
    expect(s.meatSafeOn).toBe('2026-12-03');
    expect(s.courseDay).toEqual({ n: 3, of: 5 });
  });

  it('ENDS_TOMORROW, SAFE and CLEARANCE_LOGGED', () => {
    expect(courseState(base, '2026-12-01').status).toBe('ENDS_TOMORROW');
    expect(courseState(base, '2026-12-02').status).toBe('SAFE');
    expect(courseState({ ...base, cleared: true }, '2026-11-22').status).toBe('CLEARANCE_LOGGED');
  });

  it('before the start the course day is 0', () => {
    expect(courseState(base, '2026-11-18').courseDay).toEqual({ n: 0, of: 5 });
  });
});
