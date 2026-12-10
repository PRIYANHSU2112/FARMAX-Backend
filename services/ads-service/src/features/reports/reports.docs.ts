import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  ADVERTISER_HEADER,
  AUTH_VENDOR,
  IDEMPOTENCY_HEADER,
  VENDOR_ADS_TAG,
  ok,
  page,
} from '../../docs/shared.js';

const doc = (
  d: Omit<RouteDocs, 'tag' | 'auth' | 'headers'> & { permission: string },
): RouteDocs => ({
  tag: VENDOR_ADS_TAG,
  auth: AUTH_VENDOR,
  headers:
    d.permission === 'vendor_ads.manage'
      ? { ...IDEMPOTENCY_HEADER, ...ADVERTISER_HEADER }
      : ADVERTISER_HEADER,
  ...d,
});
const data = (description: string, example: unknown) => ({
  status: 200 as const,
  description,
  data: Joi.any(),
  example: ok(example),
});
const RANGE =
  'IST days `from`..`to` (inclusive, ≤ 366 days); `campaignId` and `territoryCode` (district) narrow it. Spend = net fares of delivered slot-days (after discount and bonus, before GST). Orders are read live: a later cancellation drops out.';

const scheduleExample = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5f01',
  cadence: 'MONTHLY',
  format: 'xlsx',
  filters: { territoryCode: 'WG' },
  nextRunAt: '2027-01-01T01:30:00.000Z',
  lastRunAt: null,
  createdAt: '2026-12-08T06:10:00.000Z',
};

export const REPORT_DOCS = {
  overview: doc({
    summary: 'Ads overview',
    description:
      'Spend this month, bookings per status, wallet, average daily spend (last 30 days) and runway (cash ÷ that), and the next 5 open days of P1 / P5 for the last audience used (`reason` when none: NO_AUDIENCE, PLACEMENT_NOT_ALLOWED …).',
    permission: 'vendor_ads.view',
    success: data('Overview', {
      month: '2026-12',
      spend: '51292.00',
      bookings: {
        total: 11,
        byStatus: { LIVE: 2, PAUSED: 1, PENDING_AUTHORIZATION: 2, RETURNED: 1, SCHEDULED: 1 },
        live: 2,
        paused: 1,
        inReview: 2,
        returned: 1,
        scheduled: 1,
      },
      wallet: { cash: '105630.00', bonus: '5000.00', closed: false },
      averageDailySpend: '1709.00',
      runwayDays: 61,
      nextOpenDays: [
        {
          placementCode: 'P1_HOME_HERO',
          days: [{ day: '2026-12-10', fare: '1590.00', seatsLeft: 3 }],
          reason: null,
        },
      ],
    }),
  }),
  summary: doc({
    summary: 'Performance: metrics on one row',
    description: `${RANGE} Unique farms past 180 days are a lower bound (farm rows are kept 180 days). \`change\` compares with the same number of days before.`,
    permission: 'vendor_ads.view',
    success: data('Summary', {
      from: '2026-09-01',
      to: '2026-10-04',
      impressions: 142380,
      uniqueFarms: 1118,
      frequency: 2.1,
      frequencyCap: 3,
      clicks: 4412,
      ctr: 0.031,
      addToCarts: 612,
      addToCartRate: 0.1387,
      leads: 46,
      costPerLead: '1410.00',
      orders: 214,
      leadOrders: 12,
      gmv: '1460000.00',
      leadGmv: '82000.00',
      attributedGmv: '1542000.00',
      roas: 7.6,
      costPerOrder: '897.00',
      spend: '202800.00',
      booked: '240000.00',
      creditedDays: 2,
      credited: '843.00',
      change: { impressionsPct: 18, ctrPoints: 0.4 },
    }),
  }),
  funnel: doc({
    summary: 'Performance: funnel and GMV vs spend by week',
    description: `${RANGE} Weeks start on Monday.`,
    permission: 'vendor_ads.view',
    success: data('Funnel', {
      steps: [
        { step: 'IMPRESSIONS', count: 142380 },
        { step: 'UNIQUE_FARMS', count: 1118 },
        { step: 'CLICKS', count: 4412 },
        { step: 'ADD_TO_CARTS', count: 612 },
        { step: 'SALES_CALLS', count: 46 },
        { step: 'ORDERS', count: 226 },
      ],
      weekly: [
        { weekStart: '2026-09-28', gmv: '310000.00', spend: '42000.00', orders: 48, roas: 7.38 },
      ],
    }),
  }),
  byTerritory: doc({
    summary: 'Performance: by mandal and production type',
    description: `${RANGE} Rows stop at mandal level (no farm appears). A mandal or production type seen by fewer farms than the audience minimum (25) is hidden and only counted. A booking's spend is split evenly over its mandals; production types share spend by views.`,
    permission: 'vendor_ads.view',
    success: data('By territory', {
      minFarms: 25,
      mandals: [
        {
          mandalKey: 'WG:Tanuku',
          territoryCode: 'WG',
          mandal: 'Tanuku',
          impressions: 27310,
          farms: 214,
          ctr: 0.029,
          salesCalls: 9,
          orders: 40,
          gmv: '270000.00',
          spend: '38900.00',
          roas: 6.94,
        },
      ],
      hiddenMandals: 1,
      productionTypes: [
        {
          productionType: 'BROILER',
          impressions: 90000,
          farms: 700,
          ctr: 0.032,
          salesCalls: 30,
          orders: 150,
          gmv: '1000000.00',
          spend: '128000.00',
          roas: 7.81,
        },
      ],
      hiddenProductionTypes: 1,
    }),
  }),
  export: doc({
    summary: 'Performance: export (XLSX or PDF)',
    description: `${RANGE} Sheets: Summary, Funnel, By week, By territory, By production type (small cells hidden as on screen). Every export is audited (user, time, filters).`,
    permission: 'vendor_ads.view',
    success: {
      status: 200,
      description: 'The file (attachment)',
      headers: {
        'Content-Type': {
          description:
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet or application/pdf',
          schema: { type: 'string' as const },
        },
      },
    },
  }),
  schedules: doc({
    summary: 'My report schedules',
    permission: 'vendor_ads.view',
    success: {
      status: 200,
      description: 'Schedules',
      data: Joi.array().items(Joi.object()),
      paginated: true,
      example: page([scheduleExample]),
    },
  }),
  schedule: doc({
    summary: 'Schedule a performance report',
    description:
      'Weekly (Mondays 07:00 IST, last Mon–Sun) or monthly (the 1st 07:00 IST, last month). At the run you get an in-app message with the period; the file is built when you open the export link (no vendor data in mail attachments). At most 10 schedules.',
    permission: 'vendor_ads.manage',
    requestExample: { cadence: 'MONTHLY', format: 'xlsx', territoryCode: 'WG' },
    success: {
      status: 201,
      description: 'Scheduled',
      data: Joi.any(),
      example: ok(scheduleExample),
    },
    errors: [409, 422],
  }),
  unschedule: doc({
    summary: 'Stop a report schedule',
    permission: 'vendor_ads.manage',
    success: data('Stopped', { stopped: true }),
    errors: [404],
  }),
} satisfies Record<string, RouteDocs>;
