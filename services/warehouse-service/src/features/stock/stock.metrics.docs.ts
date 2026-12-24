import { metricValueSchema } from '@farmx/common/metrics';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_ADMIN } from '../../docs/shared.js';
import { OWNER_FILTERS } from './stock.rules.js';

/** Same tag as the fulfilment metrics (registered once in routes/index.ts). */
const METRICS_TAG = 'Admin Warehouse Metrics';

const DAY = Joi.string().example('2026-12-10');
const ID = Joi.string().example('01940000-0000-7000-8000-000000000001');
const PCT = Joi.number().allow(null).example(72.5);
const INR = Joi.number().example(18450.5).description('Rupees');
const RANGE =
  'Between two India days (both inclusive, at most 92 apart), each against the period of the same length just before. Cached 60 s, or 1 h for a range wholly in the past.';
const VALUE =
  'Values in rupees at the selling price, else MRP (D-74 stock value basis); units with neither are counted in `unpricedUnits` with no value.';

const doc = (permission: string, d: Omit<RouteDocs, 'tag' | 'auth' | 'permission'>): RouteDocs => ({
  tag: METRICS_TAG,
  auth: AUTH_ADMIN,
  permission,
  ...d,
});
const units = { units: Joi.number().integer(), value: INR };

export const STOCK_METRICS_DOCS = {
  stockRisk: doc('inventory.view', {
    summary: 'Consignment stock and expiry metrics (K14, #52–58)',
    description: `${RANGE} ${VALUE} Stock positions are read now; ledger figures use the range. \`k14\` = units sold while 90 to 30 days of shelf life were left ÷ units that entered that zone and are finished (sold, reached 30 days, or left stock), over batches whose 30-days-left day is in the range (target 70 %; platform-wide). \`sellThrough60\` = SOR units issued ÷ received for receipts at least 60 days old (last 365 days, rejects excluded). Consignment (SOR; \`consignmentFlagged\` = ₹ of FLAGGED): FLAGGED = damaged, quarantined, expired or returned units, plus near-expiry (≤ 90 days) or dead stock; UNSOLD = the rest in custody; SOLD = SOR units issued in the range (settled vs pending waits for vendor settlement). Ladder: T1 61–90, T2 31–60, T3 0–30 days to expiry. Dead = no issue and no receipt for 60 days. Due for return = SOR received 180+ days ago (the return-proposal workflow is not built). \`expiryWriteOffs\` = expired units written off (no discount ladder exists, so every one counts). Stock-outs = SKU-days with nothing available at a node, for SKUs that moved there in the last 90 days (nightly snapshot at 01:00 India time; today live).`,
    success: {
      status: 200,
      description: 'Metrics',
      data: Joi.object({
        from: DAY,
        to: DAY,
        metrics: Joi.array().items(metricValueSchema),
        consignment: Joi.array().items(
          Joi.object({ slice: Joi.string().valid('UNSOLD', 'FLAGGED', 'SOLD'), ...units }),
        ),
        sellThrough: Joi.array().items(
          Joi.object({
            band: Joi.string().valid('D0_30', 'D31_60', 'D61_90', 'D91_180', 'D181_PLUS'),
            received: Joi.number().integer(),
            issued: Joi.number().integer(),
            pct: PCT,
          }),
        ),
        ladder: Joi.array().items(
          Joi.object({ tier: Joi.string().valid('T1', 'T2', 'T3'), ...units }),
        ),
        dead: Joi.object({ ...units, skus: Joi.number().integer() }),
        dueForReturn: Joi.object({ ...units, skus: Joi.number().integer() }),
        stockouts: Joi.array().items(
          Joi.object({
            warehouseId: ID,
            skuDays: Joi.number().integer(),
            skus: Joi.number().integer(),
          }),
        ),
        unpricedUnits: Joi.number().integer(),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'WmsStockRiskMetrics' }),
    },
  }),
  writeOff: doc('reports.view', {
    summary: 'FarmX write-off (K5, #50) at cost',
    description: `${RANGE} Write-offs FarmX pays for: FARMX-owned stock for any reason, plus SOR / JIT stock damaged or lost in custody (count loss). Left out: expired SOR stock (the vendor keeps the ageing risk) and receiving rejections (debit note to the vendor). \`k5\` = rupees at cost: the last accepted PO rate ex-GST for that SKU at that node. SOR / JIT loss is valued at what FarmX pays the vendor for it (D-77 vendor-service LOSS payables, per node; \`sorLossValue\`, NOT_AVAILABLE when vendor-service is down). Units with no value (FARMX without a cost, SOR / JIT not yet priced) are counted in \`unvaluedUnits\` ("not valued yet"), never at selling price. The K5 state counts write-offs (\`numerator\`): any write-off at all is danger, even unvalued.`,
    success: {
      status: 200,
      description: 'Metrics',
      data: Joi.object({
        from: DAY,
        to: DAY,
        metrics: Joi.array().items(metricValueSchema),
        byReason: Joi.array().items(
          Joi.object({
            ownerType: Joi.string().valid(...OWNER_FILTERS),
            fromStatus: Joi.string().allow(null).example('DAMAGED'),
            ...units,
            unvaluedUnits: Joi.number().integer(),
          }),
        ),
        byNode: Joi.array().items(
          Joi.object({ warehouseId: ID, ...units, unvaluedUnits: Joi.number().integer() }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'WmsWriteOffMetrics' }),
    },
  }),
  vendors: doc('vendors.view', {
    summary: 'Vendor metrics (#14–19): active, new, churned, cohorts, GMV retention, concentration',
    description:
      "One India month (default this month). A vendor is the vendor of the batch; it is active in a month when at least one of its units was dispatched (issued), and its GMV = issued units × the order-line price. From nightly facts (rebuilt for the months of the last 35 days at 01:00 India time); the current month includes up to yesterday. `retentionM1` = the cohort that made its first sale the month before, still active; `retentionM12` and `gmvRetention` = the cohort that started 11 months before, in its 12th month (vendors, then GMV against its first month). `concentration` = % of the month's vendor GMV from its top 20 % of vendors. `daysToFirstSale` = median days from the vendor record to its first dispatch, for vendors whose first sale was in the last 12 months. Vendor NPS and settlement exposure wait for their modules.",
    success: {
      status: 200,
      description: 'Metrics',
      data: Joi.object({
        month: Joi.string().example('2026-12'),
        metrics: Joi.array().items(metricValueSchema),
        byMonth: Joi.array().items(
          Joi.object({
            month: Joi.string().example('2026-12'),
            active: Joi.number().integer(),
            new: Joi.number().integer(),
            churned: Joi.number().integer(),
            gmv: INR,
          }),
        ),
        cohorts: Joi.array().items(
          Joi.object({
            cohort: Joi.string().example('2026-01'),
            size: Joi.number().integer(),
            cells: Joi.array().items(
              Joi.object({
                age: Joi.number().integer(),
                vendors: Joi.number().integer(),
                retainedPct: PCT,
                gmvPct: PCT,
              }),
            ),
          }),
        ),
        top: Joi.array().items(
          Joi.object({
            vendorId: ID,
            name: Joi.string().example('Godavari Agro'),
            gmv: INR,
            sharePct: PCT,
          }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'WmsVendorMetrics' }),
    },
  }),
  depth: doc('catalogue.view', {
    summary: 'Market depth (#13): in-stock SKUs per PIN × root category, thinnest first',
    description:
      'Now (cached 1 h). For every serviceable PIN, the active SKUs with stock available at any node serving it, per root category. PINs served by the same set of nodes share one row (`pins`, up to 5 `samplePins`). `emptyCells` = % of PIN × category cells with nothing in stock; `medianSkus` = median in-stock SKUs per cell. At most 200 rows, thinnest first.',
    success: {
      status: 200,
      description: 'Metrics',
      data: Joi.object({
        metrics: Joi.array().items(metricValueSchema),
        rows: Joi.array().items(
          Joi.object({
            nodes: Joi.array().items(ID),
            pins: Joi.number().integer(),
            samplePins: Joi.array().items(Joi.string().example('521201')),
            rootCategoryId: ID,
            skus: Joi.number().integer(),
          }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'WmsDepthMetrics' }),
    },
  }),
};
