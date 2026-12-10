import { metricValueSchema } from '@farmx/common/metrics';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_GLOBAL } from '../../docs/shared.js';

export const METRICS_TAG = 'Admin Logistics Metrics';
const DAY = Joi.string().example('2026-12-10');
const ID = Joi.string().example('01940000-0000-7000-8000-000000000001');
const RANGE =
  'Between two India days (both inclusive, at most 92 apart), each against the period of the same length just before. Cached 60 s, or 1 h for a range wholly in the past.';

export const METRICS_DOCS: Record<'coldChain' | 'deliveryCost', RouteDocs> = {
  coldChain: {
    tag: METRICS_TAG,
    auth: AUTH_GLOBAL,
    permission: 'cold_chain.view',
    summary: 'Cold chain (#63): deliveries in range, excursions per shipment',
    description: `${RANGE} Cold deliveries = stops delivered in the range with at least one handover logger reading. \`inRange\` = cold deliveries whose readings were all COMPLIANT (2–8 °C or the package's frozen range) ÷ cold deliveries. \`excursionsPerShipment\` = EXCURSION readings ÷ cold deliveries. \`dataIncomplete\` = cold deliveries with a DATA_INCOMPLETE reading. Readings come from the driver app at handover; a continuous IoT feed is not built yet.`,
    success: {
      status: 200,
      description: 'Metrics',
      data: Joi.object({
        from: DAY,
        to: DAY,
        previous: Joi.object({ from: DAY, to: DAY }),
        metrics: Joi.array().items(metricValueSchema),
        byNode: Joi.array().items(
          Joi.object({
            warehouseId: ID,
            coldDeliveries: Joi.number().integer(),
            inRangePct: Joi.number().allow(null).example(98.5),
            excursionsPerShipment: Joi.number().allow(null).example(0.04),
          }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'LgxColdChainMetrics' }),
    },
  },
  deliveryCost: {
    tag: METRICS_TAG,
    auth: AUTH_GLOBAL,
    permission: 'reports.view',
    summary: 'Delivery cost, driver part (#44): driver pay per node',
    description: `${RANGE} Driver pay of the daily earning statements dated in the range (India days): gross + adjustments + asset-loss deductions, every statement except REJECTED, in rupees. The panel adds the warehouse trip running costs (\`GET /v1/admin/wms/metrics/delivery-cost\`) and divides by completed orders.`,
    success: {
      status: 200,
      description: 'Driver pay',
      data: Joi.object({
        from: DAY,
        to: DAY,
        byNode: Joi.array().items(
          Joi.object({
            warehouseId: ID.allow(null),
            driverPay: Joi.number().example(12450.5),
            statements: Joi.number().integer(),
          }),
        ),
        total: Joi.number().example(48210),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'LgxDriverPayMetrics' }),
    },
  },
};
