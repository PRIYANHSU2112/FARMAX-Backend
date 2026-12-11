import { type MetricValue, kpiMetric, metric, pct, unavailable } from '@farmx/common/metrics';
import { type StatsRange, previousRange } from '@farmx/common/stats';

import type { InsightsService } from './insights.service.js';

type Revenue = Awaited<ReturnType<InsightsService['revenue']>>;

export interface AdOrders {
  orders: number;
  gmvPaise: bigint;
}

export interface AdMetrics {
  from: string;
  to: string;
  previous: StatsRange;
  /** k13 (K13), fareVsBase, impressions, clicks, ctr, adOrders, adToOrder. */
  metrics: MetricValue[];
  byPlacement: {
    placementCode: string;
    sold: number;
    offered: number;
    fillPct: number | null;
    fareVsBasePct: number | null;
  }[];
  /** The rate card's fare band around the reach-adjusted base, in % (null = no card in force). */
  fareBand: { floorPct: number; ceilingPct: number } | null;
  asOf: string;
}

export interface NetRevenueMetrics {
  from: string;
  to: string;
  previous: StatsRange;
  /** netRevenue, adRevenue (INR); vendorFees, leadFees not available yet. */
  metrics: MetricValue[];
  asOf: string;
}

const seats = (r: Revenue, code?: string) => {
  const of = code === undefined ? r.heatGrid : r.heatGrid.filter((h) => h.placementCode === code);
  return {
    sold: of.reduce((a, h) => a + h.sold, 0),
    offered: of.reduce((a, h) => a + h.offered, 0),
  };
};
/** A multiplier (1.12) as a percent (112). */
const asPct = (x: number | null) => (x === null ? null : Math.round(x * 1000) / 10);

/** #68–#71 from the Ad Revenue read (seat fill, yield, views) plus credited ad orders. */
export const toAdMetrics = (
  range: StatsRange,
  cur: Revenue,
  prev: Revenue,
  orders: { cur: AdOrders; prev: AdOrders },
  band: { min: number; max: number } | null,
  asOf: string,
): AdMetrics => {
  const s = seats(cur);
  const p = seats(prev);
  const d = cur.delivery;
  const pd = prev.delivery;
  const yields = new Map(cur.byPlacement.map((x) => [x.placementCode, x.realisedYield]));
  const codes = [
    ...new Set([...cur.heatGrid.map((h) => h.placementCode), ...yields.keys()]),
  ].sort();
  return {
    from: range.from,
    to: range.to,
    previous: previousRange(range),
    metrics: [
      {
        ...kpiMetric('k13', 'K13', s.sold, s.offered),
        previous: pct(p.sold, p.offered),
      },
      metric('fareVsBase', 'PCT', asPct(cur.kpis.realisedYield), asPct(prev.kpis.realisedYield)),
      metric('impressions', 'COUNT', d.impressions, pd.impressions),
      metric('clicks', 'COUNT', d.clicks, pd.clicks),
      {
        ...metric('ctr', 'PCT', pct(d.clicks, d.impressions), pct(pd.clicks, pd.impressions)),
        numerator: d.clicks,
        denominator: d.impressions,
      },
      metric('adOrders', 'COUNT', orders.cur.orders, orders.prev.orders),
      {
        ...metric(
          'adToOrder',
          'PCT',
          pct(orders.cur.orders, d.clicks),
          pct(orders.prev.orders, pd.clicks),
        ),
        numerator: orders.cur.orders,
        denominator: d.clicks,
      },
    ],
    byPlacement: codes.map((code) => {
      const x = seats(cur, code);
      return {
        placementCode: code,
        sold: x.sold,
        offered: x.offered,
        fillPct: pct(x.sold, x.offered),
        fareVsBasePct: asPct(yields.get(code) ?? null),
      };
    }),
    fareBand:
      band === null ? null : { floorPct: asPct(band.min) ?? 0, ceilingPct: asPct(band.max) ?? 0 },
    asOf,
  };
};

/** #4: net revenue = the parts that exist. Ads today; vendor and lead fees wait for a fee model. */
export const toNetRevenue = (
  range: StatsRange,
  cur: Revenue,
  prev: Revenue,
  asOf: string,
): NetRevenueMetrics => {
  const ads = Number(cur.kpis.revenue);
  const before = Number(prev.kpis.revenue);
  return {
    from: range.from,
    to: range.to,
    previous: previousRange(range),
    metrics: [
      metric('netRevenue', 'INR', ads, before),
      metric('adRevenue', 'INR', ads, before),
      unavailable('vendorFees', 'INR', 'a vendor-fee model'),
      unavailable('leadFees', 'INR', 'a lead-fee model'),
    ],
    asOf,
  };
};
