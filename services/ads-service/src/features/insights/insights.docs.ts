import { metricValueSchema } from '@farmx/common/metrics';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  ADMIN_ADS_BOOKINGS_TAG,
  ADMIN_ADS_MONEY_TAG,
  AUTH_ADMIN,
  ok,
  page,
} from '../../docs/shared.js';

/** Swagger section of the admin insights pages. */
export const ADMIN_ADS_INSIGHTS_TAG = 'Admin Ads Insights';

const RANGE = 'IST days `from`..`to` (inclusive, ≤ 366 days).';
const doc = (tag: string, d: Omit<RouteDocs, 'tag' | 'auth' | 'permission'>): RouteDocs => ({
  tag,
  auth: AUTH_ADMIN,
  permission: 'ads.view',
  ...d,
});
const data = (description: string, example: unknown) => ({
  status: 200 as const,
  description,
  data: Joi.any(),
  example: ok(example),
});

export const INSIGHT_DOCS = {
  bookingStats: doc(ADMIN_ADS_BOOKINGS_TAG, {
    summary: 'Ad booking stats',
    description: `${RANGE} Bookings created in the range per status, money paid and refunded; reviews waiting and overdue now.`,
    success: data('Stats', {
      from: '2026-12-01',
      to: '2026-12-31',
      total: 42,
      byStatus: { LIVE: 6, SCHEDULED: 4, PENDING_AUTHORIZATION: 3, DRAFT: 20 },
      paidValue: '410000.00',
      refunded: '18000.00',
      inReviewNow: 5,
      overdueNow: 1,
    }),
  }),
  walletStats: doc(ADMIN_ADS_MONEY_TAG, {
    summary: 'Ad wallet stats',
    description: `${RANGE} Float now (cash + bonus, a liability until served), the reconciliation gap (each wallet against the balance after its last ledger entry: 0 = in step) and money moved in the range by kind.`,
    success: data('Stats', {
      from: '2026-12-01',
      to: '2026-12-31',
      float: { wallets: 23, cash: '2060000.00', bonus: '100000.00', total: '2160000.00' },
      reconciliation: { gap: '0.00', walletsOff: 0, inStep: true },
      topUps: '900000.00',
      bonusGiven: '45000.00',
      spent: '640000.00',
      refundedToWallet: '22000.00',
      paidOut: '0.00',
      flows: [{ kind: 'TOP_UP', bucket: 'CASH', amount: '900000.00', entries: 14 }],
    }),
  }),
  results: doc(ADMIN_ADS_INSIGHTS_TAG, {
    summary: 'Ad results per booking',
    description: `${RANGE} Paid (and make-good) bookings serving in the range, newest first, with views, farms, taps, sales calls, attributed orders / GMV, spend and ROAS inside the range. \`resultsFinal\` = frozen at settle.`,
    success: {
      status: 200,
      description: 'Results',
      data: Joi.array().items(Joi.object()),
      paginated: true,
      example: page([
        {
          id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9b01',
          bookingNo: 'AD-26-0318',
          advertiser: 'Godavari Biologicals',
          placementCode: 'P1_HOME_HERO',
          status: 'LIVE',
          startDate: '2026-12-01',
          endDate: '2026-12-10',
          impressions: 46200,
          uniqueFarms: 362,
          clicks: 1478,
          ctr: 0.032,
          salesCalls: 15,
          orders: 72,
          gmv: '490000.00',
          spend: '64400.00',
          roas: 7.61,
          resultsFinal: false,
        },
      ]),
    },
  }),
  revenue: doc(ADMIN_ADS_INSIGHTS_TAG, {
    summary: 'Ad revenue (platform view)',
    description: `${RANGE} Net revenue (recognised fares of delivered slot-days minus approved credits, before GST), take rate (÷ marketplace GMV from order.paid.v1), active / repeat advertisers, fill rate and its placement × week heat grid, median vendor ROAS, wallet float, realised yield, revenue per 1,000 views, credits ratio, top-5 share, auction-ready segments (≥ 4 vendors in 4 weeks), farmer-experience guard and alerts written as actions; \`delivery\` = capped views and taps of the bookings sold in the range. Cached 60 s.`,
    success: data('Revenue', {
      from: '2026-10-01',
      to: '2026-11-30',
      delivery: { impressions: 412000, clicks: 9100 },
      kpis: {
        revenue: '840000.00',
        takeRate: 0.031,
        activeAdvertisers: 23,
        repeatRate: 0.61,
        fillRate: 0.64,
        medianVendorRoas: 5.9,
        walletFloat: '2160000.00',
      },
      heatGrid: [
        {
          placementCode: 'P1_HOME_HERO',
          weekStart: '2026-11-23',
          sold: 290,
          offered: 340,
          fill: 0.85,
        },
      ],
      alerts: [{ code: 'RAISE_BASE_FARE', placementCode: 'P1_HOME_HERO', value: 0.85 }],
    }),
  }),
  health: doc(ADMIN_ADS_INSIGHTS_TAG, {
    summary: 'Ad product health',
    description: `${RANGE} Bookings started in the range (filter by vendor, placement or objective): funnel started → live, first-pass approval, time to approval and payment to live (medians, hours), hold expiry, auto-release, blocked-audience rate and tickets per 100 bookings (no filters only), under-delivery incidents, Studio adoption, top return codes, pause causes (minutes) and the review queue / SLA. Cached 60 s.`,
    success: data('Health', {
      from: '2026-11-01',
      to: '2026-11-30',
      funnel: [
        { step: 'STARTED', count: 100, share: 1 },
        { step: 'LIVE', count: 37, share: 0.37 },
      ],
      kpis: { firstPassApproval: 0.71, timeToApprovalHours: 33.6, ticketsPer100Bookings: 4.2 },
      returnCodes: [{ code: 'CV-07', label: 'Claim beyond the approved label', count: 9 }],
      pauseCauses: [{ cause: 'STOCK_OUT', minutes: 4200, share: 0.46 }],
    }),
  }),
  metrics: doc(ADMIN_ADS_INSIGHTS_TAG, {
    summary: 'Ad metrics (#68–#71): K13 seat fill, fare vs base, views, taps, ad orders',
    description:
      'India days `from`..`to` (inclusive, at most 92 apart), each against the period of the same length just before. K13 `k13` = seat-days sold ÷ seat-days on offer for every priced placement (P1–P6; P7 messaging is not sold by seat), the Ad Revenue fill. `fareVsBase` = average fare paid ÷ the reach-adjusted base fare, in %; `fareBand` = the rate card floor and ceiling around it. `impressions` = views at least 50 % visible for 1 s, capped per farm per ad per day; `clicks` = taps. `adOrders` = orders placed in the dates and credited to an ad tap in the 7 days before (not reversed); `adToOrder` = ad orders ÷ taps in the same dates. Cached 60 s.',
    success: {
      status: 200,
      description: 'Metrics',
      data: Joi.object({
        from: Joi.string().example('2026-11-11'),
        to: Joi.string().example('2026-12-10'),
        previous: Joi.object({ from: Joi.string(), to: Joi.string() }),
        metrics: Joi.array().items(metricValueSchema),
        byPlacement: Joi.array().items(
          Joi.object({
            placementCode: Joi.string().example('P1_HOME_HERO'),
            sold: Joi.number().integer(),
            offered: Joi.number().integer(),
            fillPct: Joi.number().allow(null).example(64.2),
            fareVsBasePct: Joi.number().allow(null).example(112),
          }),
        ),
        fareBand: Joi.object({
          floorPct: Joi.number().example(60),
          ceilingPct: Joi.number().example(200),
        }).allow(null),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'AdMetrics' }),
    },
    errors: [422],
  }),
  netRevenue: {
    ...doc(ADMIN_ADS_INSIGHTS_TAG, {
      summary: 'Net revenue (#4): the parts that exist today',
      description:
        'India days `from`..`to` (at most 92 apart), against the period just before. `netRevenue` = the sum of the parts that exist: ad revenue (recognised fares of delivered slot-days minus approved credits, before GST). Vendor fees and lead fees are not available until a fee model exists. Cached 60 s.',
      success: {
        status: 200,
        description: 'Metrics',
        data: Joi.object({
          from: Joi.string().example('2026-11-11'),
          to: Joi.string().example('2026-12-10'),
          previous: Joi.object({ from: Joi.string(), to: Joi.string() }),
          metrics: Joi.array().items(metricValueSchema),
          asOf: Joi.string().isoDate(),
        }).meta({ className: 'NetRevenueMetrics' }),
      },
      errors: [422],
    }),
    permission: 'reports.view',
  },
} satisfies Record<string, RouteDocs>;
