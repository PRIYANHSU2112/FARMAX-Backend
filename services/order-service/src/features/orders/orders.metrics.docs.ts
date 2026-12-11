import { metricValueSchema } from '@farmx/common/metrics';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_ADMIN } from '../../docs/shared.js';

const TAG = 'Admin Order Metrics';
const DAY = Joi.string().example('2026-12-10');
const POINT = {
  orders: Joi.number().integer(),
  gmv: Joi.number().example(142000.5).description('Rupees (GMV, ex-GST)'),
};
const GMV_RULE =
  'GMV (D-76) = published unit price (list, tier or member, before offers and coupons) × (qty − cancelled qty), without GST and freight, of orders that are paid and not rejected, cancelled or failed, by the India day the order was placed.';

const CHANNEL_RULE =
  'GMV of lines credited to an ad tap (≤ 7 days before) or a sales call (≤ 30 days) moves from the order channel to AD_CLICK / SALES_CALL (orders 0 there: each order stays in the channel it was placed through); a cancellation moves it back.';

const doc = (
  d: Omit<RouteDocs, 'tag' | 'auth' | 'permission'> & { permission?: string },
): RouteDocs => ({
  tag: TAG,
  auth: AUTH_ADMIN,
  permission: 'reports.view',
  ...d,
});
const METRICS = Joi.array().items(metricValueSchema);
const ROLLUP =
  "Built from the nightly rollup (01:30 IST, and once when the service starts): GMV orders per farm per India month, and each farm's first and second GMV order. Cached 1 h.";
const RANGE =
  'Between two India days (both inclusive, at most 92 apart), each against the period of the same length just before.';

export const METRICS_DOCS = {
  marketplace: doc({
    summary: 'Marketplace metrics (GMV, orders, AOV, K1)',
    description: `Between two India days (both inclusive, at most 92 apart), each against the period of the same length just before. ${GMV_RULE} \`byChannel\`: ${CHANNEL_RULE} \`k1\` = orders whose every line was charged its published price ÷ orders checked (target 99 %; state LEAF ≥ target, MAIZE up to 5 points short, else DANGER). Cached 60 s, or 1 h for a range wholly in the past.`,
    success: {
      status: 200,
      description: 'Metrics',
      data: Joi.object({
        from: DAY,
        to: DAY,
        previous: Joi.object({ from: DAY, to: DAY }),
        metrics: Joi.array().items(metricValueSchema),
        byDay: Joi.array().items(Joi.object({ date: DAY, ...POINT })),
        byChannel: Joi.array().items(
          Joi.object({ channel: Joi.string().valid('APP', 'WEB', 'ASSISTED', 'AD_CLICK', 'SALES_CALL'), ...POINT }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'OrderMarketplaceMetrics' }),
      example: {
        success: true,
        data: {
          from: '2026-11-11',
          to: '2026-12-10',
          previous: { from: '2026-10-12', to: '2026-11-10' },
          metrics: [
            {
              key: 'gmv',
              unit: 'INR',
              value: 1842500,
              previous: 1610000,
              changePct: 14.4,
              available: true,
            },
            {
              key: 'orders',
              unit: 'COUNT',
              value: 412,
              previous: 380,
              changePct: 8.4,
              available: true,
            },
            {
              key: 'aov',
              unit: 'INR',
              value: 4472.09,
              previous: 4236.84,
              changePct: 5.6,
              available: true,
            },
            {
              key: 'k1',
              kpi: 'K1',
              unit: 'PCT',
              value: 100,
              numerator: 412,
              denominator: 412,
              target: 99,
              state: 'LEAF',
              previous: 100,
              available: true,
            },
          ],
          byDay: [{ date: '2026-11-11', orders: 12, gmv: 52400 }],
          byChannel: [{ channel: 'APP', orders: 390, gmv: 1750000 }],
          asOf: '2026-12-10T06:30:00.000Z',
        },
      },
    },
    errors: [422],
  }),
  growth: doc({
    summary: 'GMV growth (MoM, YoY, channel mix)',
    description: `One India month (default this month; at most 24 back). \`gmv\` against the month before (MoM) and \`gmvYoy\` against the same month a year before (YoY); this month compares month to date (\`throughDay\`). \`byMonth\` = the 13 months ending with it; \`byChannel\` = APP / WEB / ASSISTED of the month, plus AD_CLICK / SALES_CALL. ${CHANNEL_RULE} ${GMV_RULE} Cached 60 s for this month, 1 h for a past one.`,
    success: {
      status: 200,
      description: 'Growth',
      data: Joi.object({
        month: Joi.string().example('2026-12'),
        throughDay: Joi.number().integer().allow(null),
        metrics: Joi.array().items(metricValueSchema),
        byMonth: Joi.array().items(Joi.object({ month: Joi.string(), ...POINT })),
        byChannel: Joi.array().items(
          Joi.object({ channel: Joi.string(), sharePct: Joi.number().allow(null), ...POINT }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'OrderGrowthMetrics' }),
    },
    errors: [422],
  }),
  farms: doc({
    permission: 'customers.view',
    summary: 'Farm metrics (#23 active, #25–#29)',
    description: `One India month (default this month). \`activeFarms\` = farms with a GMV order in the last 30 days (live). \`spendPerFarm\` / \`ordersPerFarm\` = the month's GMV / orders ÷ farms that ordered that month (vs the month before). \`repeatRate\` = farms with 2 or more orders ÷ farms with one; \`daysToSecond\` = median days from the first to the second order; \`crossCategory\` = repeat farms whose second order has a root category the first did not (these three: all farms). \`gmvRetention\` = month-12 GMV ÷ month-1 GMV of the cohort that started 11 months before. \`concentration\` = % of the month's GMV from its top 20 % of farms. Registered / verified Farm IDs come from farm-service. ${ROLLUP} ${GMV_RULE}`,
    success: {
      status: 200,
      description: 'Farm metrics',
      data: Joi.object({
        month: Joi.string().example('2026-12'),
        metrics: METRICS,
        byMonth: Joi.array().items(
          Joi.object({
            month: Joi.string(),
            farms: Joi.number().integer(),
            orders: Joi.number().integer(),
            gmv: Joi.number(),
            spendPerFarm: Joi.number().allow(null),
          }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'OrderFarmMetrics' }),
    },
    errors: [422],
  }),
  farmRows: doc({
    permission: 'customers.view',
    summary: 'Farms behind the farm tiles (drill)',
    description: `Farms that placed a GMV order in \`month\`, highest GMV first; \`cohort\` keeps only farms whose first order was in that month (a retention-grid cell). Keyset pages of up to 100 (\`cursor\` = \`nextCursor\`). ${ROLLUP}`,
    success: {
      status: 200,
      description: 'Page of farms',
      paginated: true,
      data: Joi.array().items(
        Joi.object({
          farmId: Joi.string().uuid(),
          farmCode: Joi.string().allow(null),
          name: Joi.string().allow(null),
          persona: Joi.string()
            .allow(null)
            .description('POULTRY_FARM · HATCHERY · FEED_MILL · BACKYARD'),
          territoryCode: Joi.string().allow(null),
          orders: Joi.number().integer(),
          gmv: Joi.string().example('12400.00'),
        }).meta({ className: 'OrderFarmRow' }),
      ),
    },
    errors: [422],
  }),
  cohorts: doc({
    permission: 'customers.view',
    summary: 'Retention cohorts (#32–#35)',
    description: `The 12 cohorts (India month of a farm's first GMV order) ending with \`month\`. Per cohort and months since the first order: \`retainedPct\` (#32, ordered that month), \`everyMonthPct\` (#33, ordered in every month so far: orders, not logins), \`gmvPct\` (#34, that month's GMV ÷ the first month's). \`territory\` (#35): per delivery district and per node (warehouse id), month-1 retention (ordered again the month after) of the oldest and the newest cohort of the 12 months before \`month\`. ${ROLLUP}`,
    success: {
      status: 200,
      description: 'Cohorts',
      data: Joi.object({
        month: Joi.string(),
        cohorts: Joi.array().items(
          Joi.object({
            cohort: Joi.string().example('2026-01'),
            size: Joi.number().integer(),
            cells: Joi.array().items(
              Joi.object({
                age: Joi.number().integer(),
                farms: Joi.number().integer(),
                retainedPct: Joi.number().allow(null),
                everyMonthPct: Joi.number().allow(null),
                gmv: Joi.number(),
                gmvPct: Joi.number().allow(null),
              }),
            ),
          }),
        ),
        territory: Joi.array().items(
          Joi.object({
            kind: Joi.string().valid('district', 'node'),
            key: Joi.string().allow(null),
            oldest: Joi.object({
              cohort: Joi.string(),
              size: Joi.number().integer(),
              retainedPct: Joi.number().allow(null),
            }).allow(null),
            newest: Joi.object({
              cohort: Joi.string(),
              size: Joi.number().integer(),
              retainedPct: Joi.number().allow(null),
            }).allow(null),
          }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'OrderCohortMetrics' }),
    },
    errors: [422],
  }),
  liquidity: doc({
    permission: 'catalogue.view',
    summary: 'Supply liquidity (#9) and SKU time to first sale (#14)',
    description:
      '`liquidity` = % of active SKUs (variants) with at least one unit sold on a GMV order in the last 30 India days, overall and per root category (catalog id). `daysToFirstSale` = median days from listing (the first event that showed the SKU active) to its first GMV order, for SKUs listed since 2026-12-10 whose first order was in the last 365 days (`numerator` = SKUs counted). The vendor part of #14 is `GET /v1/admin/wms/metrics/vendors`. Cached 1 h.',
    success: {
      status: 200,
      description: 'Liquidity',
      data: Joi.object({
        metrics: METRICS,
        byCategory: Joi.array().items(
          Joi.object({
            categoryId: Joi.string().uuid().allow(null),
            active: Joi.number().integer(),
            sold: Joi.number().integer(),
            pct: Joi.number().allow(null),
          }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'OrderLiquidityMetrics' }),
    },
  }),
  rx: doc({
    permission: 'prescriptions.view',
    summary: 'Prescription share (K4) and blocked-Rx routing (#64)',
    description: `${RANGE} \`k4\` = GMV of lines dispensing a prescription ÷ pharma GMV (target 35 %). Pharma = lines of prescription-only items or under the categories in setting \`pharmaCategoryIds\` (both as at checkout), on GMV orders; line GMV = published unit price × units not cancelled. \`rxBlocked\` = prescription-only items added to a cart without a prescription (one per buyer, item and day); \`rxRouted\` = % of them followed by a vet consult about that item within 7 days. Cached 60 s, or 1 h for a past range.`,
    success: {
      status: 200,
      description: 'Rx metrics',
      data: Joi.object({
        from: DAY,
        to: DAY,
        previous: Joi.object({ from: DAY, to: DAY }),
        metrics: METRICS,
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'OrderRxMetrics' }),
    },
    errors: [422],
  }),
  selfService: doc({
    permission: 'support.view',
    summary: 'Self-service rate (K9)',
    description: `${RANGE} \`k9\` = GMV orders placed without staff help ÷ GMV orders (target 80 %). Not self-service: \`assisted\` (placed by staff, channel ASSISTED) or \`ticketed\` (a support ticket about the order raised within 7 days of placing it). Cached 60 s, or 1 h for a past range.`,
    success: {
      status: 200,
      description: 'Self-service',
      data: Joi.object({
        from: DAY,
        to: DAY,
        previous: Joi.object({ from: DAY, to: DAY }),
        metrics: METRICS,
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'OrderSelfServiceMetrics' }),
    },
    errors: [422],
  }),
};
