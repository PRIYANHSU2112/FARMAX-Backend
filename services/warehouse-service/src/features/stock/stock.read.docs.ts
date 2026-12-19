import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';
import { wmsDoc } from '../../docs/shared.js';
import { PAGE_META } from '../../middleware/paging.js';
import { STOCK_AREA } from './stock.docs.js';

const KEY = 'inventory.view';
const CACHE =
  'Cached 20 s (`fresh=1` bypasses, e.g. the SYNC button). `warehouseId` limits to one warehouse (404 outside scope); without it the whole scope is summed.';
const PAGED =
  'Keyset paging: pass `meta.nextCursor` as `cursor`. Numbered pagers may send `page` (offset ≤ 2,000 rows; deeper → 422 USE_CURSOR). `meta.total` is exact up to 10,000.';

const named = Joi.object({
  id: Joi.string(),
  code: Joi.string().allow(null),
  name: Joi.string().allow(null),
}).unknown(true);
const totals = Joi.object({
  onHand: Joi.number().integer().description('Physical packs (every status in the warehouse)'),
  available: Joi.number().integer(),
  reserved: Joi.number().integer().description('reserved + picked + packed'),
  qcHold: Joi.number().integer(),
  damaged: Joi.number().integer(),
  quarantined: Joi.number().integer(),
  expired: Joi.number().integer(),
  returned: Joi.number().integer(),
  blocked: Joi.number().integer(),
  onHold: Joi.number().integer(),
  asOf: Joi.string(),
}).meta({ className: 'StockTotals' });

const stockValueDoc = Joi.object({
  amount: Joi.string().example('1245000.00').description('₹, units × selling price, else MRP'),
  basis: Joi.string().valid('SELLING', 'MRP', 'MIXED'),
  sellingPricedPct: Joi.number().description('Share of priced units valued at selling price'),
});

const record = Joi.object({
  positionId: Joi.string(),
  product: Joi.object({
    variantId: Joi.string(),
    sku: Joi.string(),
    name: Joi.string(),
    packLabel: Joi.string(),
    imageUrl: Joi.string().allow(null),
  }),
  brand: Joi.string().allow(null),
  vendor: named.allow(null),
  warehouse: named,
  batch: Joi.object({
    id: Joi.string(),
    batchNo: Joi.string(),
    mfgDate: Joi.string().allow(null),
    isOpening: Joi.boolean(),
  }),
  bin: Joi.object({ id: Joi.string(), code: Joi.string().allow(null) }).allow(null),
  onHand: Joi.number().integer(),
  available: Joi.number().integer(),
  reserved: Joi.number().integer(),
  expiryDate: Joi.string().allow(null),
  ownership: Joi.string(),
  reviewFields: Joi.array().items(Joi.string()),
  levelStatus: Joi.string()
    .valid('IN', 'LOW', 'OUT')
    .allow(null)
    .description('SKU available vs minimum at this warehouse'),
}).meta({ className: 'StockRecord' });

const movement = Joi.object({
  id: Joi.string(),
  at: Joi.date(),
  type: Joi.string(),
  movement: Joi.string().example('Transfer out'),
  source: Joi.object({ binId: Joi.string().allow(null), label: Joi.string().allow(null) }),
  destination: Joi.object({ binId: Joi.string().allow(null), label: Joi.string().allow(null) }),
  refLink: Joi.object({ type: Joi.string(), id: Joi.string(), no: Joi.string().allow(null) }).allow(
    null,
  ),
  sku: Joi.string().allow(null),
  batchNo: Joi.string().allow(null),
  warehouse: named,
  quantity: Joi.number()
    .integer()
    .description('Signed for receipts / issues / transfers; plain qty for status changes'),
  signed: Joi.boolean(),
  reference: Joi.string().allow(null).example('TR-2611-0041'),
  refNo: Joi.string().allow(null).example('PA-2612-0007'),
  actorName: Joi.string().allow(null).example('System'),
}).meta({ className: 'StockMovement' });

const alert = Joi.object({
  product: Joi.object({ variantId: Joi.string(), sku: Joi.string(), name: Joi.string() }),
  warehouse: named,
  vendor: named.allow(null),
  brand: Joi.string().allow(null),
  available: Joi.number().integer(),
  minimum: Joi.number().integer(),
  target: Joi.number().integer(),
  inbound: Joi.number().integer(),
  levelPct: Joi.number().allow(null),
  suggested: Joi.number().integer(),
  state: Joi.string().valid('LOW', 'OUT', 'OK'),
}).meta({ className: 'StockAlert' });

/** Docs of the W4 reads for one audience. */
export const stockReadDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, o: Parameters<typeof wmsDoc>[4] = {}) => wmsDoc(aud, STOCK_AREA, s, KEY, o);
  const list = (s: string, data: Joi.Schema, description = '') =>
    d(s, {
      paginated: true,
      data: Joi.array().items(data),
      meta: PAGE_META,
      description: `${description} ${PAGED}`.trim(),
    });
  return {
    landingKpis: d('W4.00 In-stock KPIs (total, available, reserved, on hold)', {
      data: Joi.object({
        totalStock: Joi.number(),
        available: Joi.number(),
        reserved: Joi.number(),
        onHold: Joi.number(),
        unit: Joi.string(),
        asOf: Joi.string(),
      }),
      description: `On hold = QC hold + quarantined + damaged + expired + returned. ${CACHE}`,
    }),
    landingByCategory: d('W4.00 Stock by category or brand (+ location text, top mover)', {
      data: Joi.object().unknown(true),
      description: `D-78: \`level=sub\` groups by sub-category (\`rootCategoryId\` then holds the sub-category id, \`parentCategoryId\` its root; no location text). D-74: \`groupBy=brand\` returns brand segments (\`brandId\`, no location text); every segment has \`skuCount\` (SKUs in stock). Top root categories by physical qty with share %, the zones / rack ranges holding them ("Racks B-01–B-08 · Dry Zone"), an "Others" bucket, active segment count and the most issued SKU of the last 7 days. ${CACHE}`,
    }),
    landingStatusMix: d('W4.00 Stock by status + fulfilment readiness', {
      data: Joi.object().unknown(true),
      description: `Available / reserved / on hold shares. \`readiness\` (Optimal ≥ 90 · Watch 75–90 · Critical < 75) is filled once fulfilment is live (modules.fulfilment). ${CACHE}`,
    }),
    categoryMatrix: d('Inspect matrix (category × warehouse)', {
      data: Joi.object().unknown(true),
      description: `D-74 03.01: \`groupBy=brandCategory\` returns one row per brand × root category (\`brand{id,name}\`). ${CACHE}`,
    }),
    productsKpis: d('D-74 03.49 Product KPIs + health donut', {
      data: Joi.object({
        totalSkus: Joi.number().integer(),
        inStock: Joi.number().integer().description('Available above the minimum'),
        lowStock: Joi.number().integer(),
        outOfStock: Joi.number().integer(),
        nonMoving: Joi.number()
          .integer()
          .description('Velocity DEAD: in stock, nothing issued for 90 days (nightly job)'),
        stockValue: Joi.object({
          amount: Joi.string(),
          basis: Joi.string().valid('SELLING', 'MRP', 'MIXED'),
          sellingPricedPct: Joi.number(),
        }),
        health: Joi.object({
          inStockPct: Joi.number(),
          lowPct: Joi.number(),
          outPct: Joi.number(),
          nonMovingPct: Joi.number(),
        }),
        asOf: Joi.string(),
      }),
      description: `Shares are of all SKUs; non-moving overlaps the stock states. ${CACHE}`,
    }),
    productsCsv: d('D-74 03.49 Export product list CSV (same filters)', {
      description:
        'Streamed `text/csv`, at most 50,000 rows; cells starting with = + - @ are neutralised. 5 exports / minute.',
    }),
    slowMoving: d('D-74 03.49 Slow moving SKUs', {
      data: Joi.array().items(Joi.object().unknown(true)),
      description:
        'In stock with no issue for `days` (default 60); never-issued first. Rows per warehouse × SKU: `variant`, `onHand`, `lastIssuedAt`, `daysSinceLastIssue`, `velocityClass`.',
    }),
    ageing: d('D-74 03.01 Ageing & turnover buckets', {
      data: Joi.object().unknown(true),
      description: `Units and share per age bucket by position receipt date; \`buckets=30,90\` → 0–30, 31–90, > 90. ${CACHE}`,
    }),
    lookups: d('D-74 Reason codes and status labels', {
      data: Joi.object().unknown(true),
      description:
        'Adjustment, quality review (hold), relabel and variance-resolution codes; movement types, quality statuses and ownership labels. Codes are the enums the write routes accept.',
    }),
    products: list(
      'Product list (one row per SKU)',
      Joi.object().unknown(true),
      'D-74 rows add `levelPct` (on hand vs target, else minimum), `primaryBin`, `binCount` and `value` (selling price, else MRP); `tab=in|low|out`. Search (SKU / name / brand), category (incl. sub-categories), brand, vendor, stock state (ok / low / out), warehouse; sort by name / available / on hand. D-78: filters `velocityClass` (FAST / MODERATE / SLOW / DEAD) and `ownerType`; rows add `accounting`, `daysOfCover` and `velocityClass` (fastest across the warehouses).',
    ),
    batchList: list(
      'Batch and location list',
      Joi.object({
        batchId: Joi.string(),
        batchNo: Joi.string(),
        product: Joi.object({
          variantId: Joi.string(),
          sku: Joi.string().allow(null),
          name: Joi.string().allow(null),
        }),
        manufacturer: Joi.string().allow(null),
        onHand: Joi.number(),
        uom: Joi.string().allow(null),
        primaryBin: Joi.object({ id: Joi.string(), code: Joi.string().allow(null) }).allow(null),
        binCount: Joi.number(),
        mfgDate: Joi.string().allow(null),
        expiryDate: Joi.string().allow(null),
        daysToExpiry: Joi.number().allow(null),
        coa: Joi.object({ status: Joi.string(), coaId: Joi.string().allow(null) }),
        ownerType: Joi.string(),
      }),
      'Batches with stock, earliest expiry first. Numbered pages with `total`.',
    ),
    batchListKpis: d('Batch KPIs', {
      data: Joi.object({
        batches: Joi.number(),
        units: Joi.number(),
        nearExpiry30d: Joi.number().description('Batches expiring within 30 days'),
        coaCompliantPct: Joi.number().allow(null).description('Batches with a valid certificate'),
        traceablePct: Joi.number()
          .allow(null)
          .description('Units whose batch came in with a batch number and expiry'),
        asOf: Joi.string(),
      }),
      description: CACHE,
    }),
    reorderRules: list(
      'Reorder rules as a list',
      Joi.object({
        warehouseId: Joi.string(),
        variantId: Joi.string(),
        sku: Joi.string(),
        name: Joi.string(),
        uom: Joi.string().allow(null),
        reorderLevel: Joi.number(),
        safetyStock: Joi.number(),
        targetStock: Joi.number(),
        available: Joi.number(),
        inbound: Joi.number(),
        leadTimeDays: Joi.number().allow(null),
        preferredVendor: Joi.object({ id: Joi.string(), name: Joi.string().allow(null) }).allow(
          null,
        ),
        recommendedQty: Joi.number(),
        state: Joi.string().valid('REFILL_NEEDED', 'WITHIN_LIMITS'),
      }),
      'One row per warehouse and SKU with a rule; refill-needed first.',
    ),
    mismatches: d('Physical vs accounting mismatches by SKU', {
      data: Joi.object({
        summary: Joi.object(),
        byCategory: Joi.array(),
        items: Joi.array(),
        page: Joi.number(),
        limit: Joi.number(),
        total: Joi.number(),
      }),
      description:
        'Live figures: a SKU is listed while units are accepted or held at receipt without a GRN. `RECOUNT_REQUESTED` = an open SKU count exists (`countId`). Resolved SKUs drop off the list. Past dates: see `stock/accounting/reconciliation`.',
    }),
    accountingKpis: d('D-74 Physical vs accounting stock KPIs (01.01, 03.01)', {
      data: Joi.object({
        physical: Joi.number().integer().description('Every custody status (in transit excluded)'),
        accounting: Joi.number()
          .integer()
          .description('physical − unposted (book stock after GRN)'),
        unposted: Joi.object({
          pendingGrn: Joi.number().integer().description('Accepted at CN, QC hold, GRN not posted'),
          rejected: Joi.number()
            .integer()
            .description('Damaged / held at receipt, awaiting disposal'),
        }),
        pendingCountDelta: Joi.number()
          .integer()
          .description('Units in adjustments awaiting approval'),
        stockValue: stockValueDoc,
        traceabilityPct: Joi.number().allow(null),
        delta: Joi.object()
          .unknown(true)
          .description(
            'Per value: {previous, changePct, basis: YESTERDAY} or null without a snapshot',
          ),
        asOf: Joi.string(),
      }),
      description: CACHE,
    }),
    reconciliation: d('D-74 End-of-day reconciliation (01.01)', {
      data: Joi.object({
        date: Joi.string(),
        opening: Joi.number().integer().allow(null),
        inbound: Joi.number().integer(),
        outbound: Joi.number().integer(),
        adjustments: Joi.number().integer(),
        closing: Joi.number().integer().allow(null),
        physical: Joi.number().integer().allow(null),
        accounting: Joi.number().integer().allow(null),
        variance: Joi.number().integer().allow(null),
        unpostedReceivings: Joi.object({ pendingGrn: Joi.number(), rejected: Joi.number() }).allow(
          null,
        ),
        pendingAdjustments: Joi.number().integer().allow(null),
        status: Joi.string().valid('MATCHED', 'PENDING', 'NOT_AVAILABLE'),
        asOf: Joi.string(),
      }),
      description: `\`date\` (IST, default today, ≤ 92 days back; future → 422). MATCHED = nothing unposted and no count adjustment pending. Past days carry ledger flows only (snapshot fields null). ${CACHE}`,
    }),
    unposted: list(
      'D-74 Unposted receivings drill-down (GRN pending / rejected awaiting disposal)',
      Joi.object({
        receiptId: Joi.string(),
        cnNo: Joi.string(),
        receivingId: Joi.string().allow(null),
        warehouse: named,
        vendor: named.allow(null),
        receivedAt: Joi.string(),
        ageHours: Joi.number().integer(),
        pendingGrnQty: Joi.number().integer(),
        rejectedUnpostedQty: Joi.number().integer(),
      }),
      'Oldest first; keyset paging only (`cursor`).',
    ),
    overviewKpis: d('W4.01 KPIs (on hand, available, reserved, QC hold, damaged, quarantined)', {
      data: totals.keys({
        nearExpiryBatches: Joi.number().integer(),
        daysOnHand: Joi.number()
          .integer()
          .allow(null)
          .description('On hand ÷ average daily issue (30 days)'),
        sorPct: Joi.number(),
        outrightPct: Joi.number().description('FarmX + JIT share'),
        traceabilityPct: Joi.number()
          .allow(null)
          .description('Units whose batch came in with a batch number and expiry'),
        delta: Joi.object()
          .unknown(true)
          .description(
            'Per value: {previous, changePct, basis: YESTERDAY} or null without a snapshot',
          ),
      }),
      description: CACHE,
    }),
    overviewWarehouses: d('W4.01 Warehouse stock table (+ share of stock)', {
      data: Joi.array().items(Joi.object().unknown(true)),
      meta: Joi.object({
        totals: Joi.object({ inflow: Joi.number(), outflow: Joi.number(), net: Joi.number() }),
        asOf: Joi.string(),
      }),
      description: `D-74 rows add \`physical\`, \`accounting\`, \`inToday\` / \`outToday\` (movement-daily, ≤ 60 s behind) and \`utilizationPct\` (bins holding stock ÷ active bins); \`meta.totals\` is today's inflow / outflow / net. ${CACHE}`,
    }),
    overviewStatusMix: d('W4.01 Stock status donut', {
      data: Joi.object().unknown(true),
      description: `Blocked = damaged + quarantined + expired (+ returned awaiting inspection). ${CACHE}`,
    }),
    records: list(
      'W4.02 All stock (warehouse × batch × bin × owner)',
      record,
      'Filters: search (SKU, product, batch or bin code), brand, category, vendor, batch, bin, expiry bucket, stock status, min / max available, date type (receipt / expiry / mfg) + from / to, zone, movement class. D-78: rows add `velocityClass`, `lastCountedAt`, `qcStatus`, `grnNo`.',
    ),
    recordsCsv: d('W4.02 Export CSV (same filters)', {
      description:
        'Streamed `text/csv`; cells starting with = + - @ are neutralised. 5 exports / minute.',
    }),
    filterOptions: d('Filter dropdown options (typeahead)', { data: Joi.array().items(named) }),
    productHeader: d('W4.03 Product header (image, SKU, brand, category, vendor)', {
      data: Joi.object().unknown(true),
    }),
    productKpis: d('W4.03 Product KPIs', { data: totals }),
    productWarehouses: d('W4.03 Stock by warehouse', {
      data: Joi.array().items(Joi.object().unknown(true)),
    }),
    productBatches: d('W4.03 Batches tab', {
      data: Joi.array().items(Joi.object().unknown(true)),
      description: 'FEFO order; opening balances (no expiry) last.',
    }),
    productAvailability: d('W4.03 Availability tab', {
      data: Joi.object().unknown(true),
      description: 'Only released (AVAILABLE) stock can be promised to customer orders.',
    }),
    productMovements: list('W4.03 Movement history', movement),
    productUnits: list('Unit QR records of a product', Joi.object().unknown(true)),
    batchHeader: d('W4.04 Batch header (CN, warehouse, mfg, expiry, bins, ownership, quality)', {
      data: Joi.object().unknown(true),
    }),
    batchKpis: d('W4.04 Batch KPIs', { data: totals }),
    batchTraceability: d('W4.04 Batch overview / traceability', {
      data: Joi.object().unknown(true),
      description: 'Receipt (CN) → bins → transfers / issues.',
    }),
    batchUnits: list(
      'W4.04 QR units tab',
      Joi.object().unknown(true),
      'Unit QR (FX-<batch>-<seq>), bin and status; serialized batches only.',
    ),
    unit: d('View one unit (QR)', {
      data: Joi.object().unknown(true),
      description:
        'D-74 W7 adds parentCode, print / scan status, label {jobNo, receiptId, cnNo, grnNo, lineNo}, receiptId, cnNo, grnNo and history[] (prints, reprints, scans; newest first). Legacy units without a label job: nulls and [].',
    }),
    batchQuality: d('W4.04 COA & quality tab', {
      data: Joi.object().unknown(true),
      description:
        'COA reference, certificate status, quality review and a 5-minute signed link to the COA PDF.',
    }),
    batchMovements: list('W4.04 Batch movement history', movement),
    movements: list(
      'W4.09 Movement ledger',
      movement,
      'Filter by movement type, warehouse, zone, SKU, batch, bin, actor, direction (in / out), reference, dates. Each row carries `source {binId, label}`, `destination {binId, label}` and `refLink {type, id, no}`; moves recorded before D-78 have no source bin (label "Not in a bin").',
    ),
    movementKpis: d('Movement totals (same filters as the ledger)', {
      data: Joi.object({
        movements: Joi.number(),
        inCount: Joi.number(),
        inUnits: Joi.number(),
        outCount: Joi.number(),
        outUnits: Joi.number(),
        netUnits: Joi.number(),
        documents: Joi.number().description('Distinct reference numbers'),
      }),
      errors: [422],
      description: '`from` + `to` required, max 92 days.',
    }),
    movementsCsv: d('W4.09 Export ledger CSV', {
      description: 'Streamed `text/csv`. 5 exports / minute.',
    }),
    movement: d('W4.09 Movement details', {
      data: Joi.object().unknown(true),
      description: 'Statuses, bin, deltas sent to inventory, reason and actor.',
    }),
    ownershipKpis: d('W4.10 Ownership KPIs (SOR, FarmX, JIT)', {
      data: Joi.object().unknown(true),
      description: `Per owner: \`onHand\`, \`pctOfTotal\`, \`value\` (selling price, else MRP); SOR adds \`vendorCount\`. D-77: \`titlePending\` {units, value} = vendor-owned units on live shipments whose title has not passed yet (order line price); \`ageingRisk\` {units, value} = SOR units past the return window. ${CACHE}`,
    }),
    ownershipAgeing: d('D-74 01.05 Ownership ageing & return buckets', {
      data: Joi.object().unknown(true),
      description: `Units per age bucket of one owner model (default SOR, \`buckets=30,60,90\`); Age counts from the batch's first receipt (putaway and transfers keep it); each bucket has \`value\` (selling price, else MRP). SOR adds \`returnDue\` {units, value} past the return window of the active ownership rule (default 180 days, BL-09). ${CACHE}`,
    }),
    ownershipVendors: list(
      'D-74 01.05 Ownership by vendor',
      Joi.object().unknown(true),
      'Per vendor: `vendor{id,code,name,gstin}`, `activeSkus`, `units`, `value`, `ageingOver60`, `returnDue` + `dueWithin30` + `risk` HIGH/MEDIUM/LOW/NONE (SOR only; return window of the active ownership rule, default 180 days). FarmX stock with no supplier is the "FarmX Central" row. Keyset paging (`cursor`); `q` matches vendor name or code.',
    ),
    ownership: list('W4.10 Stock by ownership', Joi.object().unknown(true)),
    alertKpis: d('W4.06 Depletion KPIs', { data: Joi.object().unknown(true), description: CACHE }),
    alerts: list(
      'W4.06 SKU depletion alerts (all / low / out)',
      alert,
      'Low = 0 < available ≤ minimum; out = no sellable stock where a minimum or target is set. Suggested = target (or minimum) − available − open inbound.',
    ),
    alertCount: d('Header badge "Alerts · n"', {
      data: Joi.object({ count: Joi.number(), low: Joi.number(), out: Joi.number() }),
    }),
    restockPlan: list(
      'W4.07 Monthly restock plan',
      alert,
      'Filters: month, vendor, brand, warehouse.',
    ),
    restockPlanItem: d('W4.07 Review one plan line', {
      data: Joi.object().unknown(true),
      description: 'Last 3 months of issues, open inbound, lead time, target and suggestion.',
    }),
  } satisfies Record<string, RouteDocs>;
};
