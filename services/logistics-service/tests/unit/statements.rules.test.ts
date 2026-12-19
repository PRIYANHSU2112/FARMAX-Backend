import { describe, expect, it } from 'vitest';

import type { TdsRule } from '../../src/features/settings/index.js';
import {
  fyRange,
  priceTrips,
  statementNo,
  stopMinutes,
  tdsDue,
  totals,
} from '../../src/features/statements/statements.rules.js';

const rates = {
  rateCardId: 'rc',
  basePerTripPaise: 25_000,
  perKmPaise: 1_400,
  perStopPaise: 3_000,
  perFailedStopPaise: 1_500,
  perTransferDropPaise: 5_000,
  assetLossPaise: 150_000,
  waitingFreeMin: 20,
  waitingPerHourPaise: 12_000,
};
const trip = (o: Partial<Parameters<typeof priceTrips>[0][number]> = {}) => ({
  tripId: 't1',
  tripNo: 'TRP-1',
  gpsKm: 42.37,
  plannedKm: 40,
  largestGapMin: 3,
  delivered: 7,
  failed: 1,
  drops: 0,
  lostAssets: 0,
  stopMinutes: [],
  rates,
  ...o,
});
const review = { kmLowPct: 70, kmHighPct: 150, maxGapMin: 15 };

describe('priceTrips', () => {
  it('prices base + km (0.1 km, HALF_UP) + stops + attempts in paise', () => {
    const p = priceTrips([trip()], 60, review);
    expect(p.lines.map((l) => [l.type, l.qty, l.amountPaise])).toEqual([
      ['BASE', 1, 25_000],
      ['KM', 42.4, 59_360],
      ['STOPS', 7, 21_000],
      ['FAILED', 1, 1_500],
    ]);
    expect(p).toMatchObject({
      grossPaise: 106_860,
      deductionsPaise: 0,
      paidKm: 42.4,
      kmReview: false,
    });
  });

  it('caps paid km at the odometer distance (deadhead is not paid) and flags km review', () => {
    const p = priceTrips(
      [trip({ gpsKm: 64 }), trip({ tripId: 't2', tripNo: 'TRP-2', gpsKm: 40, plannedKm: 0 })],
      80,
      review,
    );
    expect(p.paidKm).toBe(80);
    expect(p.lines.filter((l) => l.type === 'KM').map((l) => l.qty)).toEqual([49.2, 30.8]);
    expect(p.kmReviewReasons).toEqual(['ODOMETER_CAP', 'KM_ABOVE_PLAN']);
  });

  it('flags low km and GPS gaps; lost assets are deductions; no card → missing', () => {
    const p = priceTrips(
      [
        trip({ gpsKm: 10, largestGapMin: 40, lostAssets: 2 }),
        trip({ tripId: 't2', tripNo: 'TRP-2', rates: null }),
      ],
      null,
      review,
    );
    expect(p.kmReviewReasons).toEqual(['KM_BELOW_PLAN', 'GPS_GAP']);
    expect(p.deductionsPaise).toBe(-300_000);
    expect(p.missingCard).toEqual(['TRP-2']);
  });
});

describe('D-80 P8 waiting pay', () => {
  it('pays the minutes over the free ones, per stop, by the hour', () => {
    // 10 and 20 min are free; 45 → 25 min, 27 → 7 min = 32 min × ₹120 ÷ 60 = ₹64.
    const p = priceTrips([trip({ stopMinutes: [10, 20, 45, 27] })], 60, review);
    expect(p.lines.at(-1)).toMatchObject({ type: 'WAITING', qty: 32, amountPaise: 6_400 });
    expect(p.grossPaise).toBe(106_860 + 6_400);
    const off = { ...rates, waitingPerHourPaise: 0 };
    const none = priceTrips([trip({ stopMinutes: [90], rates: off })], 60, review);
    expect(none.lines.some((l) => l.type === 'WAITING')).toBe(false);
  });

  it('counts from arrival to the handover (the device time) or the failure', () => {
    const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 10, m));
    const v = { status: 'DELIVERED', arrivedAt: at(0), occurredAt: at(34), failedAt: null };
    expect(stopMinutes(v)).toBe(34);
    expect(stopMinutes({ ...v, status: 'FAILED', occurredAt: null, failedAt: at(25) })).toBe(25);
    expect(stopMinutes({ ...v, arrivedAt: null })).toBeNull();
    expect(stopMinutes({ ...v, status: 'SKIPPED' })).toBeNull();
  });
});

describe('tdsDue (194C defaults)', () => {
  const rule: TdsRule = {
    enabled: true,
    section: '194C',
    rateWithPanPct: 1,
    rateWithoutPanPct: 20,
    singleThresholdPaise: 3_000_000,
    annualThresholdPaise: 10_000_000,
  };
  const pan = { panVerified: true, exempt: false };

  it('nothing below both thresholds; single payment over ₹30,000 is taxed', () => {
    expect(tdsDue(rule, pan, 200_000, { basePaise: 0, tdsPaise: 0 }).tdsPaise).toBe(0);
    expect(tdsDue(rule, pan, 3_500_000, { basePaise: 0, tdsPaise: 0 })).toMatchObject({
      tdsPaise: 35_000,
      basis: 'SINGLE',
    });
  });

  it('first crossing of ₹1,00,000 in the year catches up the earlier untaxed payments', () => {
    expect(tdsDue(rule, pan, 500_000, { basePaise: 9_800_000, tdsPaise: 0 })).toMatchObject({
      tdsPaise: 103_000,
      basis: 'ANNUAL_CATCH_UP',
    });
    expect(tdsDue(rule, pan, 500_000, { basePaise: 10_300_000, tdsPaise: 103_000 })).toMatchObject({
      tdsPaise: 5_000,
      basis: 'ANNUAL',
    });
  });

  it('no verified PAN → 20 %; exemption needs a verified PAN; disabled (employees) → 0', () => {
    expect(
      tdsDue(rule, { panVerified: false, exempt: false }, 3_500_000, { basePaise: 0, tdsPaise: 0 })
        .tdsPaise,
    ).toBe(700_000);
    expect(
      tdsDue(rule, { panVerified: true, exempt: true }, 3_500_000, { basePaise: 0, tdsPaise: 0 })
        .basis,
    ).toBe('EXEMPT_194C6');
    expect(
      tdsDue(rule, { panVerified: false, exempt: true }, 3_500_000, { basePaise: 0, tdsPaise: 0 })
        .tdsPaise,
    ).toBe(700_000);
    expect(
      tdsDue({ ...rule, enabled: false }, pan, 9_999_999, { basePaise: 0, tdsPaise: 0 }).tdsPaise,
    ).toBe(0);
  });
});

describe('totals, FY, numbers', () => {
  it('never pays below zero: the rest is carried forward', () => {
    expect(
      totals({
        grossPaise: 100,
        deductionsPaise: -300,
        adjustmentsPaise: 0,
        carryInPaise: 0,
        tdsPaise: 0,
      }),
    ).toEqual({
      payablePaise: 0,
      carryForwardPaise: -200,
    });
    expect(
      totals({
        grossPaise: 1_000,
        deductionsPaise: 0,
        adjustmentsPaise: 50,
        carryInPaise: -200,
        tdsPaise: 10,
      }),
    ).toEqual({
      payablePaise: 840,
      carryForwardPaise: 0,
    });
  });

  it('financial year runs April to March', () => {
    expect(fyRange(new Date('2027-03-31T00:00:00Z')).from.toISOString().slice(0, 10)).toBe(
      '2026-04-01',
    );
    expect(fyRange(new Date('2027-04-01T00:00:00Z')).to.toISOString().slice(0, 10)).toBe(
      '2028-04-01',
    );
  });

  it('statement numbers', () => {
    expect(statementNo('0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c01', '2026-12-03')).toBe(
      'ES-261203-3C4D9C01',
    );
  });
});
