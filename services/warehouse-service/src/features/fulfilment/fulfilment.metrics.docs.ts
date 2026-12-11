import { metricValueSchema } from '@farmx/common/metrics';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_ADMIN } from '../../docs/shared.js';

export const METRICS_TAG = 'Admin Warehouse Metrics';
const DAY = Joi.string().example('2026-12-10');
const ID = Joi.string().example('01940000-0000-7000-8000-000000000001');
const PCT = Joi.number().allow(null).example(96.4);
const RANGE =
  'Between two India days (both inclusive, at most 92 apart), each against the period of the same length just before. Cached 60 s, or 1 h for a range wholly in the past.';
const ORDER_RULE =
  'Counted per ORDER, on the India day of its last delivery, once it is complete (no open shipment and no OPEN backorder); grouped under its primary node (the warehouse that shipped most of its lines). Days before today come from the nightly rows (rebuilt for the last 35 days); today is computed live with the same rules.';

const doc = (d: Omit<RouteDocs, 'tag' | 'auth' | 'permission'>): RouteDocs => ({
  tag: METRICS_TAG,
  auth: AUTH_ADMIN,
  permission: 'reports.view',
  ...d,
});
const cost = {
  orders: Joi.number().integer(),
  tripCost: Joi.number().example(18450.5).description('Rupees'),
};

export const FULFILMENT_METRICS_DOCS = {
  fulfilment: doc({
    summary:
      'Fulfilment metrics (K6, OTIF, fill rate, perfect order, cycle time, split, cancellations, failures, POD)',
    description: `${RANGE} ${ORDER_RULE} \`k6\` = orders whose last delivery was at or before the ORIGINAL promisedBy (a rescheduled slot never moves it) ÷ orders with a promise (target 95 %). \`otif\` = on time and every line in full (Σ delivered ≥ ordered − cancelled, per variant). \`fillRate\` = orders with no backorder, reallocation, short pick or shortage exception ÷ completed orders. \`perfectOrder\` = on time × in full × no damage exception × documents complete (a POD on every delivered shipment and an active e-way bill above the threshold). \`cycleP50Hours\` / \`cycleP90Hours\` = paid → scan-out of the last shipment. \`splitOrders\` = more than one shipment. \`cancelBeforePick\` = paid orders received that were cancelled before any picking ÷ paid orders received. \`deliveryFailure\` = failed delivery attempts ÷ attempts. \`podCoverage\` = delivered consignments with an OTP-verified POD and a photo ÷ delivered consignments.`,
    success: {
      status: 200,
      description: 'Metrics',
      data: Joi.object({
        from: DAY,
        to: DAY,
        previous: Joi.object({ from: DAY, to: DAY }),
        metrics: Joi.array().items(metricValueSchema),
        byDay: Joi.array().items(
          Joi.object({ date: DAY, orders: Joi.number().integer(), onTimePct: PCT, otifPct: PCT }),
        ),
        byNode: Joi.array().items(
          Joi.object({
            warehouseId: ID,
            orders: Joi.number().integer(),
            onTimePct: PCT,
            otifPct: PCT,
            fillPct: PCT,
            perfectPct: PCT,
            splitPct: PCT,
            cycleP50Hours: Joi.number().allow(null),
            cycleP90Hours: Joi.number().allow(null),
            podPct: PCT,
            failedPct: PCT,
          }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'WmsFulfilmentMetrics' }),
    },
  }),
  deliveryCost: doc({
    summary:
      'Delivery cost, warehouse part (#44): trip running costs per node, package type and weight band',
    description: `${RANGE} Running costs (fuel, toll, upkeep) entered on trips in the range, in rupees. Per node with its completed orders (same rule as the fulfilment metrics); per main package type and shipment weight band, each trip's cost is split equally over its shipments and \`orders\` counts the distinct orders on those shipments. The panel adds driver pay from logistics (\`GET /v1/admin/logistics/metrics/delivery-cost\`) for ₹ per order by node.`,
    success: {
      status: 200,
      description: 'Costs',
      data: Joi.object({
        from: DAY,
        to: DAY,
        total: Joi.object(cost),
        byNode: Joi.array().items(Joi.object({ warehouseId: ID, ...cost })),
        byPack: Joi.array().items(
          Joi.object({
            packType: Joi.string().example('BOX').description('NONE = no package recorded'),
            ...cost,
          }),
        ),
        byWeight: Joi.array().items(
          Joi.object({
            band: Joi.string().valid('UP_TO_25_KG', '25_TO_100_KG', '100_TO_500_KG', 'OVER_500_KG'),
            ...cost,
          }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'WmsDeliveryCostMetrics' }),
    },
  }),
  nodes: doc({
    summary: 'Node health (#45): status, reason, days limited, weather holds',
    description: `${RANGE} Every node (not in SETUP) with its current status and the reason of its last change, the days it spent LIMITED inside the range (status history) and the open WEATHER holds on orders it still has to ship.`,
    success: {
      status: 200,
      description: 'Nodes',
      data: Joi.object({
        from: DAY,
        to: DAY,
        metrics: Joi.array().items(metricValueSchema),
        nodes: Joi.array().items(
          Joi.object({
            warehouseId: ID,
            code: Joi.string().example('NZV'),
            name: Joi.string().example('Nuzvid depot'),
            status: Joi.string().valid('ACTIVE', 'LIMITED', 'INACTIVE'),
            reason: Joi.string().allow(null).example('Heavy rain, roads closed'),
            since: Joi.string().isoDate().allow(null),
            limitedDays: Joi.number().example(1.5),
            weatherHolds: Joi.number().integer(),
          }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'WmsNodeHealth' }),
    },
  }),
  coa: {
    ...doc({
      summary: 'COA coverage (K3, #59) per delivered consignment, by node',
      description: `${RANGE} One consignment = one shipment, counted on the India day of delivery. \`k3\` = consignments whose every batch that needs a COA (the SKU has an active quality spec) had a VALID certificate at delivery ÷ delivered consignments with at least one such batch (target 100 %). NONE, SAMPLE_REFERENCE, EXPIRED and REJECTED fail. The state is a snapshot taken at delivery; consignments delivered before 2026-12-10 use the certificate copy at release time. Failed COAs: quality-service \`GET /v1/admin/quality/coas/stats\` (REJECTED).`,
      success: {
        status: 200,
        description: 'Metrics',
        data: Joi.object({
          from: DAY,
          to: DAY,
          metrics: Joi.array().items(metricValueSchema),
          byNode: Joi.array().items(
            Joi.object({
              warehouseId: ID,
              consignments: Joi.number().integer(),
              complete: Joi.number().integer(),
              pct: PCT,
            }),
          ),
          asOf: Joi.string().isoDate(),
        }).meta({ className: 'WmsCoaMetrics' }),
      },
    }),
    permission: 'traceability.coa_view',
  },
};
