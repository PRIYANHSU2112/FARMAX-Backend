import { describe, expect, it } from 'vitest';

import {
  type DayFareInput,
  dayFare,
  fillBucketOf,
  reachBase,
  taxFor,
} from '../../src/features/placements/placements.rules.js';
import type { RateCardConfig } from '../../src/features/placements/placements.types.js';
import { rateCardConfigSchema } from '../../src/features/placements/placements.validation.js';

/** The launch card seeded by the migration, with the guide's peak days (19–20 Oct). */
const card: RateCardConfig = {
  placements: {
    P1_HOME_HERO: { baseFareRupees: 600, capacity: 5 },
    P2_CATEGORY_BANNER: { baseFareRupees: 350, capacity: 1 },
    P3_SPONSORED_PRODUCT: { baseFareRupees: 250, capacity: 2 },
    P4_FEED_CARD: { baseFareRupees: 300, capacity: 4 },
    P5_INTERSTITIAL: { baseFareRupees: 900, capacity: 1 },
    P6_CLEARANCE: { baseFareRupees: 200, capacity: 3 },
  },
  fillBuckets: [
    { tag: 'SAVER', upToPercent: 40, multiplier: 0.85 },
    { tag: 'STANDARD', upToPercent: 70, multiplier: 1 },
    { tag: 'FLEX', upToPercent: 90, multiplier: 1.25 },
    { tag: 'LAST_SLOTS', upToPercent: 100, multiplier: 1.5 },
  ],
  seasons: { LEAN: 0.85, NORMAL: 1, PEAK: 1.25 },
  seasonCalendar: [
    { from: '2026-10-19', to: '2026-10-20', season: 'PEAK' },
    { from: '2026-11-02', to: '2026-11-04', season: 'LEAN' },
  ],
  leadTime: { earlyDays: 21, earlyMultiplier: 0.95, lateDays: 7, lateMultiplier: 1.1 },
  lastMinute: { hours: 48, multiplier: 0.7 },
  clamp: { min: 0.6, max: 2 },
  blackoutDays: [],
  minAudienceFarms: 25,
  frequencyCap: 3,
  holdMinutes: 15,
  topUpBonus: { minRupees: 100000, percent: 5 },
  launchPartnerPercent: 25,
  workingHours: {
    timezone: 'Asia/Kolkata',
    weekdays: [1, 2, 3, 4, 5, 6],
    start: '09:30',
    end: '18:30',
  },
  holidays: [],
  reviewSlaMinutes: { authorization: 240, validation: 540, clinical: 540 },
};

/** Guide seat map: P1 home hero, 300 farms in 3 mandals = 15 seats a day. */
const p1 = (over: Partial<DayFareInput>): DayFareInput => ({
  baseFareRupees: 600,
  reachFarms: 300,
  day: '2026-10-14',
  leadDays: 10,
  seatsTaken: 8,
  seatsTotal: 15,
  lastMinute: false,
  ...over,
});
const SAVER = 2;
const FLEX = 11;
const LAST = 14;

describe('fare engine (guide seat map, P1 × 300 farms)', () => {
  it('reach-adjusted base: ₹600 × (300/100)^0.8 = ₹1,445; floor ₹867, ceiling ₹2,890', () => {
    expect(reachBase(600, 300)).toBe(1445);
    const fare = dayFare(card, p1({}));
    expect(fare).toMatchObject({
      reachBase: 1445,
      season: 'NORMAL',
      fillTag: 'STANDARD',
      leadMultiplier: 1,
      floor: 867,
      ceiling: 2890,
      fare: 1445,
      clamped: false,
    });
  });

  it.each([
    ['Standard, under 7 days', { leadDays: 3 }, 1590],
    [
      'Flex, last minute (replaces the lead-time premium)',
      { leadDays: 1, seatsTaken: FLEX, lastMinute: true },
      1264,
    ],
    ['Flex, under 7 days', { leadDays: 4, seatsTaken: FLEX }, 1987],
    ['Saver, under 7 days', { leadDays: 6, seatsTaken: SAVER }, 1351],
    ['Saver, 7–20 days', { leadDays: 8, seatsTaken: SAVER }, 1228],
    ['Flex, 7–20 days', { leadDays: 12, seatsTaken: FLEX }, 1806],
    ['Peak, Standard', { day: '2026-10-19', leadDays: 15 }, 1806],
    ['Peak, Last slots', { day: '2026-10-20', leadDays: 16, seatsTaken: LAST }, 2709],
    ['Saver, 21 days or more', { day: '2026-10-25', leadDays: 21, seatsTaken: SAVER }, 1167],
  ] as const)('%s → ₹%s', (_label, over, fare) => {
    expect(dayFare(card, p1(over)).fare).toBe(fare);
  });

  it('clamps to the band: ceiling ₹2,890 and floor ₹867', () => {
    const high = dayFare(card, p1({ day: '2026-10-20', leadDays: 3, seatsTaken: LAST }));
    expect(high).toMatchObject({ fare: 2890, clamped: true });
    const low = dayFare(
      card,
      p1({ day: '2026-11-03', leadDays: 1, seatsTaken: 0, lastMinute: true }),
    );
    expect(low).toMatchObject({ season: 'LEAN', fillTag: 'SAVER', fare: 867, clamped: true });
  });

  it('seat tag counts the seat being taken: 6 of 15 = 40 % is Saver, 13 of 15 Flex, 14 of 15 Last slots', () => {
    expect(fillBucketOf(card, 5, 15).tag).toBe('SAVER');
    expect(fillBucketOf(card, 6, 15).tag).toBe('STANDARD');
    expect(fillBucketOf(card, 12, 15).tag).toBe('FLEX');
    expect(fillBucketOf(card, 13, 15).tag).toBe('LAST_SLOTS');
    expect(fillBucketOf(card, 14, 15).tag).toBe('LAST_SLOTS');
  });

  it('ten selected days = ₹15,568 + CGST ₹1,401 + SGST ₹1,401 = ₹18,370 (buyer in AP)', () => {
    const fares = [1228, 1228, 1445, 1445, 1806, 1445, 1228, 1806, 2709, 1228];
    const subtotal = fares.reduce((sum, fare) => sum + fare, 0);
    expect(subtotal).toBe(15_568);
    expect(taxFor(subtotal, '37', '37')).toEqual({
      taxable: 15_568,
      cgst: 1401,
      sgst: 1401,
      igst: 0,
      total: 18_370,
    });
  });

  it('a buyer in another state pays IGST 18 %', () => {
    expect(taxFor(15_568, '36', '37')).toEqual({
      taxable: 15_568,
      cgst: 0,
      sgst: 0,
      igst: 2802,
      total: 18_370,
    });
  });
});

describe('rate card rules', () => {
  const check = (config: unknown) => rateCardConfigSchema.validate(config, { abortEarly: false });

  it('accepts the launch card', () => {
    expect(check(card).error).toBeUndefined();
  });

  it.each([
    ['seat tags out of order', { fillBuckets: [...card.fillBuckets].reverse() }],
    ['a multiplier with 3 decimals', { seasons: { ...card.seasons, PEAK: 1.255 } }],
    [
      'overlapping seasons',
      {
        seasonCalendar: [
          { from: '2026-10-19', to: '2026-10-25', season: 'PEAK' },
          { from: '2026-10-25', to: '2026-10-30', season: 'LEAN' },
        ],
      },
    ],
    ['an audience floor under 25', { minAudienceFarms: 20 }],
    ['late lead days not below early', { leadTime: { ...card.leadTime, lateDays: 21 } }],
    ['a missing placement', { placements: { ...card.placements, P6_CLEARANCE: undefined } }],
    [
      'working hours that end before they start',
      { workingHours: { ...card.workingHours, end: '09:00' } },
    ],
    ['a day that does not exist', { holidays: ['2026-02-30'] }],
  ])('rejects %s', (_label, over) => {
    expect(check({ ...card, ...over }).error).toBeDefined();
  });
});
