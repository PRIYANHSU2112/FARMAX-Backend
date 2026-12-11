import { describe, expect, it } from 'vitest';

import { toAdMetrics, toNetRevenue } from '../../src/features/insights/insights.metrics.js';

type Revenue = Parameters<typeof toAdMetrics>[1];

const rev = (x: {
  heat: [string, number, number][];
  yields: [string, number | null][];
  realisedYield: number | null;
  revenue: string;
  impressions: number;
  clicks: number;
}) =>
  ({
    heatGrid: x.heat.map(([placementCode, sold, offered]) => ({
      placementCode,
      weekStart: '2026-12-07',
      sold,
      offered,
      fill: null,
    })),
    byPlacement: x.yields.map(([placementCode, realisedYield]) => ({
      placementCode,
      revenue: '0.00',
      soldDays: 0,
      realisedYield,
    })),
    kpis: { realisedYield: x.realisedYield, revenue: x.revenue },
    delivery: { impressions: x.impressions, clicks: x.clicks },
  }) as unknown as Revenue;

const range = { from: '2026-12-01', to: '2026-12-10' };
const cur = rev({
  heat: [
    ['P1_HOME_HERO', 30, 40],
    ['P1_HOME_HERO', 10, 20],
    ['P4_FEED_CARD', 5, 40],
  ],
  yields: [
    ['P1_HOME_HERO', 1.124],
    ['P6_CLEARANCE', null],
  ],
  realisedYield: 1.05,
  revenue: '84000.50',
  impressions: 2000,
  clicks: 50,
});
const prev = rev({
  heat: [['P1_HOME_HERO', 10, 40]],
  yields: [],
  realisedYield: null,
  revenue: '0.00',
  impressions: 0,
  clicks: 0,
});

describe('ad metrics (#68–#71)', () => {
  const r = toAdMetrics(
    range,
    cur,
    prev,
    { cur: { orders: 4, gmvPaise: 0n }, prev: { orders: 0, gmvPaise: 0n } },
    { min: 0.6, max: 2 },
    'now',
  );
  const m = (key: string) => r.metrics.find((x) => x.key === key);

  it('K13 = all sold seat-days ÷ offered, with target, state and the previous period', () => {
    expect(m('k13')).toMatchObject({
      kpi: 'K13',
      value: 45,
      numerator: 45,
      denominator: 100,
      target: 60,
      state: 'DANGER',
      previous: 25,
    });
  });

  it('views, taps, CTR, ad orders and ad-to-order; nothing to compare with → null change', () => {
    expect(m('fareVsBase')).toMatchObject({ value: 105, previous: null });
    expect(m('impressions')).toMatchObject({ value: 2000, previous: 0, changePct: null });
    expect(m('ctr')).toMatchObject({ value: 2.5, numerator: 50, denominator: 2000 });
    expect(m('adOrders')?.value).toBe(4);
    expect(m('adToOrder')).toMatchObject({ value: 8, numerator: 4, denominator: 50 });
  });

  it('per placement: fill and fare vs base; placements with only one side still listed', () => {
    expect(r.byPlacement).toEqual([
      { placementCode: 'P1_HOME_HERO', sold: 40, offered: 60, fillPct: 66.7, fareVsBasePct: 112.4 },
      { placementCode: 'P4_FEED_CARD', sold: 5, offered: 40, fillPct: 12.5, fareVsBasePct: null },
      { placementCode: 'P6_CLEARANCE', sold: 0, offered: 0, fillPct: null, fareVsBasePct: null },
    ]);
    expect(r.fareBand).toEqual({ floorPct: 60, ceilingPct: 200 });
    expect(r.previous).toEqual({ from: '2026-11-21', to: '2026-11-30' });
  });

  it('no rate card in force → no fare band', () => {
    const none = toAdMetrics(
      range,
      cur,
      prev,
      { cur: { orders: 0, gmvPaise: 0n }, prev: { orders: 0, gmvPaise: 0n } },
      null,
      'now',
    );
    expect(none.fareBand).toBeNull();
    expect(none.metrics.find((x) => x.key === 'adToOrder')?.value).toBe(0);
  });
});

describe('net revenue (#4)', () => {
  it('= ad revenue today; vendor and lead fees not available yet', () => {
    const r = toNetRevenue(range, cur, prev, 'now');
    expect(r.metrics).toEqual([
      expect.objectContaining({ key: 'netRevenue', unit: 'INR', value: 84000.5, previous: 0 }),
      expect.objectContaining({ key: 'adRevenue', value: 84000.5 }),
      expect.objectContaining({ key: 'vendorFees', available: false, value: null }),
      expect.objectContaining({ key: 'leadFees', available: false, value: null }),
    ]);
  });
});
