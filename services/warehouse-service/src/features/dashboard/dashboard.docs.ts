import Joi from 'joi';

import { wmsDoc } from '../../docs/shared.js';
import type { Audience } from '../../middleware/guards.js';

export const DASHBOARD_AREA = 'Dashboard';
export const ALERTS_AREA = 'Alerts';

const id = Joi.string().example('01940000-0000-7000-8000-000000000001');
const delta = Joi.object({ pct: Joi.number().allow(null).example(4.2), previous: Joi.number().allow(null), vs: Joi.string().example('yesterday') });
const fig = Joi.object({ value: Joi.number(), delta });
const CACHE =
  'Cached 60 s per scope + query + minute; send `If-None-Match` with the last `ETag` → 304. Read models only (lag ≤ 60 s, see `asOf`). Without `warehouseId` = every warehouse the caller can see.';

const alert = Joi.object({
  id,
  type: Joi.string().valid('LOW_STOCK', 'OUT_OF_STOCK', 'EXPIRY', 'DELAYED', 'EXCEPTION', 'GATE_BLOCKED', 'BIN', 'COUNT_DUE', 'QUALITY', 'INVOICE', 'PACK_MATERIAL', 'REDELIVERY', 'MAINTENANCE_DUE'),
  severity: Joi.string().valid('LOW', 'MEDIUM', 'HIGH', 'CRITICAL'),
  subject: Joi.object({ kind: Joi.string().example('SKU'), id: id.allow(null), label: Joi.string().example('Layer premix 25 kg') }),
  detail: Joi.string().example('12 available, reorder level 40'),
  warehouse: Joi.object({ id, code: Joi.string().allow(null), name: Joi.string().allow(null) }),
  raisedAt: Joi.string(),
  status: Joi.string().valid('OPEN', 'ACKNOWLEDGED', 'RESOLVED'),
  acknowledgedAt: Joi.string().allow(null),
  resolvedAt: Joi.string().allow(null),
  action: Joi.object({ label: Joi.string().example('Create restock'), kind: Joi.string().example('RESTOCK_PREFILL'), refId: id.allow(null), deepLink: Joi.string().allow(null) }).allow(null),
}).meta({ className: 'WmsAlert' });

const sla = Joi.object({ otifPct: Joi.number().example(95), cycleHours: Joi.number().example(8), onTimeDispatchPct: Joi.number().example(99), dockToStockHours: Joi.number().example(6) });

export const dashboardDocs = (aud: Audience) => {
  const d = (summary: string, perm: string, o: Parameters<typeof wmsDoc>[4] = {}) => wmsDoc(aud, DASHBOARD_AREA, summary, perm, o);
  const a = (summary: string, perm: string, o: Parameters<typeof wmsDoc>[4] = {}) => wmsDoc(aud, ALERTS_AREA, summary, perm, o);
  return {
    kpis: d('Dashboard KPI row (01.01 / 01.07 / 01.12 / 01.14 / 03.50)', 'inventory.view', {
      data: Joi.object({
        physical: fig,
        accounting: fig,
        varianceToReconcile: Joi.object({ value: Joi.number(), pendingGrn: Joi.number(), rejected: Joi.number() }),
        stockValue: Joi.object({ amount: Joi.string().example('1245000.00'), basis: Joi.string().valid('SELLING', 'MRP', 'MIXED'), sellingPricedPct: Joi.number(), delta }),
        onHand: fig,
        available: fig,
        reserved: Joi.object({ value: Joi.number() }),
        qcHold: fig,
        onOrders: Joi.object({ value: Joi.number() }),
        newOrders: Joi.object({ value: Joi.number() }),
        ordersInProcess: Joi.object({ value: Joi.number() }),
        dispatchReady: Joi.object({ value: Joi.number() }),
        receivingPending: Joi.object({ value: Joi.number(), grnPending: Joi.number() }),
        pendingTasks: Joi.object({ total: Joi.number(), pick: Joi.number(), pack: Joi.number(), putaway: Joi.number(), count: Joi.number(), replenish: Joi.number() }),
        inbound: fig,
        outbound: fig,
        hasActivityToday: Joi.boolean().description('false → 01.11 empty state'),
        period: Joi.object({ from: Joi.string(), to: Joi.string() }),
        asOf: Joi.string(),
      }),
      errors: [404, 422],
      description: `One call replaces 4–5. Point values (physical, accounting, value, available, QC hold) compare with yesterday's daily row; inbound / outbound cover \`from\`–\`to\` (default today, ≤ 92 days) vs the previous period of equal length. Stock value = units × selling price, else MRP (decision 2). ${CACHE}`,
    }),
    categoryMovement: d('Stock movement by category (01.01)', 'inventory.view', {
      data: Joi.object({ from: Joi.string(), to: Joi.string(), items: Joi.array().items(Joi.object({ rootCategoryId: id.allow(null), name: Joi.string().allow(null), inbound: Joi.number(), outbound: Joi.number() })) }),
      errors: [404, 422],
      description: `Top 20 root categories by units moved; default last 7 days. ${CACHE}`,
    }),
    trend: d('Inbound vs outbound + on hand per day (01.02 / 01.07 / 01.13 / 03.50)', 'inventory.view', {
      data: Joi.object({
        from: Joi.string(),
        to: Joi.string(),
        series: Joi.array().items(Joi.object({ day: Joi.string(), inbound: Joi.number(), outbound: Joi.number(), onHand: Joi.number().allow(null) })),
        totals: Joi.object({ inbound: Joi.number(), outbound: Joi.number() }),
        asOf: Joi.string(),
      }),
      errors: [404, 422],
      description: `Default last 30 days, max 92. onHand = the physical figure of the day's stats row (null before D-74 rows exist). ${CACHE}`,
    }),
    velocity: d('Stock velocity + ABC (01.01)', 'inventory.view', {
      data: Joi.object({
        fast: Joi.number(),
        moderate: Joi.number(),
        slow: Joi.number(),
        dead: Joi.number(),
        unclassified: Joi.number(),
        thresholds: Joi.object({ fastPer30d: Joi.number(), moderatePer30d: Joi.number(), deadAfterDays: Joi.number() }),
        abc: Joi.object({ a: Joi.number(), b: Joi.number(), c: Joi.number(), unclassified: Joi.number() }),
        note: Joi.string(),
      }),
      errors: [404],
      description: `SKU counts with stock. FAST ≥ 100 units issued / 30 days, MODERATE ≥ 20, SLOW = issued within 90 days, DEAD = none. ABC by issued value over 90 days (A 80 %, B 15 %, C 5 %). ${CACHE}`,
    }),
    actions: d('Action counts (01.01)', 'inventory.view', {
      data: Joi.object({ items: Joi.array().items(Joi.object({ key: Joi.string(), label: Joi.string(), count: Joi.number(), deepLink: Joi.string() })) }),
      errors: [404],
      description: `restockPending, nearExpiryBatches, grnPending, putawayPending, countApprovals. ${CACHE}`,
    }),
    topMovers: d('Top movers (01.12 / 01.13)', 'inventory.view', {
      data: Joi.object({
        days: Joi.number(),
        items: Joi.array().items(
          Joi.object({ variant: Joi.object({ id, sku: Joi.string().allow(null), name: Joi.string().allow(null), imageUrl: Joi.string().allow(null) }), warehouseId: id, issued: Joi.number(), previous: Joi.number(), changePct: Joi.number().allow(null), onHand: Joi.number() }),
        ),
      }),
      errors: [404],
      description: `Units issued in the last 7 days vs the 7 before (nightly). ${CACHE}`,
    }),
    opsCards: d('Ops cards (01.07 / 01.14)', 'inventory.view', {
      data: Joi.object({
        gate: Joi.object({ inQueue: Joi.number(), blocked: Joi.number(), atDock: Joi.number() }),
        putaway: Joi.object({ done: Joi.number(), pending: Joi.number() }),
        pickPack: Joi.object({ inProgress: Joi.number(), activePickTasks: Joi.number(), completePct: Joi.number().allow(null) }),
        dock: Joi.object({ inDock: Joi.number(), total: Joi.number() }),
        storage: Joi.object({ occupiedPct: Joi.number().allow(null), occupiedBins: Joi.number(), totalBins: Joi.number(), nearExpiry: Joi.number(), quarantine: Joi.number() }),
        asOf: Joi.string(),
      }),
      errors: [404],
      description: `Gate (queued / blocked / at dock), put-away today, pick & pack (complete % = dispatched today ÷ (dispatched + in process)), docks, storage occupancy (bins holding stock ÷ active bins), near-expiry batches, quarantined units. ${CACHE}`,
    }),
    todayActivity: d("Today's activity (01.14)", 'inventory.view', {
      data: Joi.object({ date: Joi.string(), receipts: Joi.number(), putaways: Joi.number(), dispatches: Joi.number(), transfers: Joi.number() }),
      errors: [404],
      description: CACHE,
    }),
    sla: d('SLA metrics (01.08)', 'inventory.view', {
      data: Joi.object({
        from: Joi.string(),
        to: Joi.string(),
        metrics: Joi.array().items(
          Joi.object({
            key: Joi.string().valid('OTIF', 'ORDER_CYCLE', 'ON_TIME_DISPATCH', 'DOCK_TO_STOCK'),
            label: Joi.string(),
            unit: Joi.string().valid('%', 'h'),
            target: Joi.number(),
            actual: Joi.number().allow(null),
            variance: Joi.number().allow(null),
            status: Joi.string().valid('MET', 'BREACH', 'NO_DATA'),
            trend: Joi.array().items(Joi.object({ day: Joi.string(), value: Joi.number().allow(null) })),
          }),
        ),
        future: Joi.array().items(Joi.string()),
      }),
      errors: [404, 422],
      description: `From fulfilment daily rows. OTIF = on time in full ÷ delivered; cycle = minutes ÷ fulfilled; dock-to-stock = gate-in (or CN) → put-away done. Targets: \`GET/PUT /dashboard/sla/targets\`. Pick accuracy is FUTURE (W9). ${CACHE}`,
    }),
    slaBreaches: d('SLA breaches (01.08)', 'inventory.view', {
      data: Joi.object({ from: Joi.string(), to: Joi.string(), items: Joi.array().items(Joi.object({ key: Joi.string(), label: Joi.string(), count: Joi.number(), delta })), future: Joi.array().items(Joi.string()) }),
      errors: [404, 422],
      description: `Delayed dispatch / delivery vs the previous period. Cold-vault wait and route divergence are FUTURE. ${CACHE}`,
    }),
    slaTargets: d('SLA targets', 'inventory.view', { data: sla }),
    setSlaTargets: d('Update SLA targets', 'inventory.configure', { data: sla, errors: [422], description: 'GLOBAL setting `sla.targets`; audited.' }),
    alerts: a('Alerts (01.09)', 'inventory.view', {
      data: Joi.array().items(alert),
      paginated: true,
      errors: [404, 422],
      description:
        'Raised by the alerts sweep (every 5 min) from stock levels, near expiry, delayed shipments, open exceptions (EXCEPTION / BIN / QUALITY), gate blocks and counts (due / frozen too long); a condition that clears resolves its alert (AUTO). Default tab OPEN,ACKNOWLEDGED; RESOLVED needs `from` + `to` (IST, ≤ 92 days). Temperature alerts are FUTURE (W10).',
    }),
    alertCounts: a('Alert tab badges', 'inventory.view', {
      data: Joi.object({ total: Joi.number(), byStatus: Joi.object(), byType: Joi.object(), bySeverity: Joi.object() }),
      errors: [404],
    }),
    acknowledge: a('Acknowledge an alert', 'inventory.exception_raise', {
      data: alert,
      errors: [404],
      description: 'OPEN → ACKNOWLEDGED; idempotent; audited. The alert stays live until its condition clears.',
    }),
    alertsCsv: a('Export alerts (CSV)', 'inventory.view', {
      errors: [404, 422],
      description: 'Same filters as the list; streamed, capped at 50,000 rows. RESOLVED needs `from` + `to`.',
    }),
  };
};
