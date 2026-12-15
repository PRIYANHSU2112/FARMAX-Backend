import { createHash } from 'node:crypto';

import { ValidationError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { MAX_RANGE_DAYS } from '../../middleware/range.js';
import { istDayOf } from '../stock/index.js';

const KEY = 'inventory.view';
const DAY = 86_400_000;
const TTL = 60;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (day: string, n: number) => ymd(new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY));
const pct = (part: number, whole: number) => (whole <= 0 ? null : Math.round((part / whole) * 1000) / 10);
const round1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
const delta = (cur: number, prev: number | null, vs: string) => ({
  pct: prev === null || prev === 0 ? null : Math.round(((cur - prev) / Math.abs(prev)) * 1000) / 10,
  previous: prev,
  vs,
});
const fig = (value: number, prev: number | null, vs = 'yesterday') => ({ value, delta: delta(value, prev, vs) });

/** SLA targets (setting `sla.targets`, per warehouse override). */
export interface SlaTargets {
  otifPct: number;
  cycleHours: number;
  onTimeDispatchPct: number;
  dockToStockHours: number;
}
export const SLA_DEFAULTS: SlaTargets = { otifPct: 95, cycleHours: 8, onTimeDispatchPct: 99, dockToStockHours: 6 };
const SLA_KEY = 'sla.targets';

export interface Cached<T> {
  etag: string | null;
  body: T;
  notModified: boolean;
}

type Deps = Pick<
  Cradle,
  | 'stockRollups'
  | 'statsService'
  | 'fulfilmentQueries'
  | 'floorService'
  | 'countsService'
  | 'receivingService'
  | 'restockService'
  | 'gateDashboard'
  | 'docksService'
  | 'storageService'
  | 'catalogClient'
  | 'warehousesService'
  | 'stockSettings'
  | 'runInTransaction'
  | 'auditService'
  | 'redis'
>;

/**
 * D-74 W1 dashboards (01.01–01.14, 03.50). Read models only: the stats daily rows, movement-daily,
 * the stock summary (snapshot, velocity), fulfilment daily, plus live open-work counts of each
 * feature. Each widget is its own call, cached 60 s per scope + query + minute (ETag → 304).
 * Redis down → computed from Postgres, no ETag.
 */
export class DashboardService {
  constructor(private readonly deps: Deps) {}

  scope(caller: Caller, warehouseId?: string): 'ALL' | readonly string[] {
    if (warehouseId !== undefined) {
      caller.access.require(KEY, warehouseId);
      return [warehouseId];
    }
    return caller.access.scope(KEY);
  }

  private async ids(scope: 'ALL' | readonly string[]): Promise<string[]> {
    return scope === 'ALL' ? (await this.deps.warehousesService.visible('ALL')).map((w) => w.id) : [...scope];
  }

  async cached<T>(caller: Caller, name: string, warehouseId: string | undefined, query: unknown, compute: () => Promise<T>, ifNoneMatch?: string): Promise<Cached<T>> {
    const scope = this.scope(caller, warehouseId);
    const bucket = Math.floor(Date.now() / (TTL * 1000));
    const hash = createHash('sha1')
      .update(JSON.stringify([name, scope === 'ALL' ? 'ALL' : [...scope].sort(), query ?? null]))
      .digest('hex')
      .slice(0, 16);
    const key = `warehouse:dash:${hash}:${String(bucket)}`;
    const etag = `"d${hash}-${String(bucket)}"`;
    try {
      const hit = await this.deps.redis.get(key);
      if (hit !== null) return ifNoneMatch === etag ? { etag, body: undefined as T, notModified: true } : { etag, body: JSON.parse(hit) as T, notModified: false };
    } catch {
      return { etag: null, body: await compute(), notModified: false };
    }
    const body = await compute();
    await this.deps.redis.set(key, JSON.stringify(body), 'EX', TTL).catch(() => undefined);
    return { etag, body, notModified: false };
  }

  private range(from: string | undefined, to: string | undefined, days: number) {
    const today = ymd(istDayOf().day);
    const t = to ?? today;
    const f = from ?? addDays(t, -(days - 1));
    if (f > t) throw new ValidationError([{ path: 'querystring.from', message: 'must be on or before `to`' }]);
    const span = Math.round((Date.parse(t) - Date.parse(f)) / DAY) + 1;
    if (span > MAX_RANGE_DAYS) throw new ValidationError([{ path: 'querystring.from', message: `at most ${String(MAX_RANGE_DAYS)} days` }]);
    return { from: f, to: t, span };
  }

  // ── 01.01 / 01.07 / 01.12 / 01.14 / 03.50 KPI rows ──

  kpis(caller: Caller, warehouseId: string | undefined, q: { from?: string; to?: string }, inm?: string) {
    return this.cached(caller, 'kpis', warehouseId, q, async () => {
      const scope = this.scope(caller, warehouseId);
      const r = this.range(q.from, q.to, 1);
      const today = istDayOf();
      const yesterday = addDays(ymd(today.day), -1);
      const prevFrom = addDays(r.from, -r.span);
      const [snap, sums, orders, floor, counts, recv] = await Promise.all([
        this.ids(scope).then((ids) => this.deps.stockRollups.snapshot(ids)),
        this.deps.statsService.daySums(scope, prevFrom < yesterday ? prevFrom : yesterday, r.to),
        this.deps.fulfilmentQueries.orderFacts(scope, warehouseId),
        this.deps.floorService.facts(scope, warehouseId, today.from),
        this.deps.countsService.kpis(caller, warehouseId),
        this.deps.receivingService.counts(caller, warehouseId),
      ]);
      const s = [...snap.values()];
      const tot = (f: (x: (typeof s)[number]) => number) => s.reduce((a, x) => a + f(x), 0);
      const y = sums.find((d) => d.day === yesterday) ?? null;
      const flows = await this.deps.stockRollups.trend(scope, new Date(`${prevFrom}T00:00:00Z`), new Date(`${r.to}T00:00:00Z`));
      const inRange = (from: string, to: string, k: 'inbound' | 'outbound') => flows.filter((d) => d.day >= from && d.day <= to).reduce((a, d) => a + d[k], 0);
      const prevTo = addDays(r.from, -1);
      const st = (...k: string[]) => k.reduce((a, x) => a + (orders.byStatus.get(x) ?? 0), 0);
      const pick = st('ALLOCATED', 'ASSIGNED', 'PICKING');
      const pack = st('PACKING', 'QC');
      const physical = tot((x) => x.physical);
      const accounting = tot((x) => x.accounting);
      const priced = tot((x) => x.pricedUnits);
      const selling = tot((x) => x.sellingPricedUnits);
      const value = s.reduce((a, x) => a + Number(x.valueAmount), 0);
      const inbound = inRange(r.from, r.to, 'inbound');
      const outbound = inRange(r.from, r.to, 'outbound');
      const tasks = { pick, pack, putaway: floor.PUTAWAY.open, count: counts.scheduled + counts.inProgress, replenish: floor.REPLENISH.open + floor.BIN_TRANSFER.open };
      return {
        physical: fig(physical, y?.physical ?? null),
        accounting: fig(accounting, y?.accounting ?? null),
        varianceToReconcile: { value: physical - accounting, pendingGrn: tot((x) => x.pendingGrn), rejected: tot((x) => x.rejected) },
        stockValue: {
          amount: value.toFixed(2),
          basis: selling === 0 ? 'MRP' : selling >= priced ? 'SELLING' : 'MIXED',
          sellingPricedPct: pct(selling, priced) ?? 0,
          delta: delta(value, y === null ? null : Number(y.stockValue), 'yesterday'),
        },
        onHand: fig(physical, y?.physical ?? null),
        available: fig(tot((x) => x.available), y?.available ?? null),
        reserved: { value: tot((x) => x.reserved) },
        qcHold: fig(tot((x) => x.qcHold), y?.qcHold ?? null),
        onOrders: { value: tot((x) => x.reserved) },
        newOrders: { value: orders.newOrders },
        ordersInProcess: { value: pick + pack },
        dispatchReady: { value: st('READY_TO_DISPATCH') },
        receivingPending: { value: recv.pending - recv.grnPending, grnPending: recv.grnPending },
        pendingTasks: { total: Object.values(tasks).reduce((a, b) => a + b, 0), ...tasks },
        inbound: fig(inbound, inRange(prevFrom, prevTo, 'inbound'), 'previous period'),
        outbound: fig(outbound, inRange(prevFrom, prevTo, 'outbound'), 'previous period'),
        hasActivityToday: inRange(ymd(today.day), ymd(today.day), 'inbound') + inRange(ymd(today.day), ymd(today.day), 'outbound') > 0 || orders.newOrders > 0,
        period: { from: r.from, to: r.to },
        asOf: new Date().toISOString(),
      };
    }, inm);
  }

  // ── 01.01 category movement, 01.02 / 01.07 / 01.13 / 03.50 trend ──

  categoryMovement(caller: Caller, warehouseId: string | undefined, q: { from?: string; to?: string }, inm?: string) {
    return this.cached(caller, 'cat-move', warehouseId, q, async () => {
      const r = this.range(q.from, q.to, 7);
      const [rows, names] = await Promise.all([
        this.deps.stockRollups.byCategory(this.scope(caller, warehouseId), new Date(`${r.from}T00:00:00Z`), new Date(`${r.to}T00:00:00Z`)),
        this.deps.catalogClient.categories().then((m) => m ?? new Map<string, string>()),
      ]);
      return {
        from: r.from,
        to: r.to,
        items: rows.map((x) => ({ rootCategoryId: x.rootCategoryId, name: x.rootCategoryId === null ? 'Unclassified' : (names.get(x.rootCategoryId) ?? null), inbound: x.inbound, outbound: x.outbound })),
      };
    }, inm);
  }

  movementTrend(caller: Caller, warehouseId: string | undefined, q: { from?: string; to?: string; variantId?: string }, inm?: string) {
    return this.cached(caller, 'trend', warehouseId, q, async () => {
      const scope = this.scope(caller, warehouseId);
      const r = this.range(q.from, q.to, 30);
      const from = new Date(`${r.from}T00:00:00Z`);
      const to = new Date(`${r.to}T00:00:00Z`);
      // One SKU has no daily on-hand snapshot: its `onHand` stays null.
      const [flows, sums] = await Promise.all([
        q.variantId === undefined ? this.deps.stockRollups.trend(scope, from, to) : this.deps.stockRollups.trendOfVariant(scope, q.variantId, from, to),
        q.variantId === undefined ? this.deps.statsService.daySums(scope, r.from, r.to) : [],
      ]);
      const days = Array.from({ length: r.span }, (_, i) => addDays(r.from, i)).map((day) => {
        const f = flows.find((x) => x.day === day);
        return { day, inbound: f?.inbound ?? 0, outbound: f?.outbound ?? 0, onHand: sums.find((x) => x.day === day)?.physical ?? null };
      });
      return {
        from: r.from,
        to: r.to,
        series: days,
        totals: { inbound: days.reduce((a, d) => a + d.inbound, 0), outbound: days.reduce((a, d) => a + d.outbound, 0) },
        asOf: new Date().toISOString(),
      };
    }, inm);
  }

  // ── 01.01 velocity + actions, 01.12 top movers ──

  velocity(caller: Caller, warehouseId: string | undefined, inm?: string) {
    return this.cached(caller, 'velocity', warehouseId, null, async () => {
      const scope = this.scope(caller, warehouseId);
      const [v, abc] = await Promise.all([this.deps.stockRollups.velocity(scope), this.deps.stockRollups.abc(scope)]);
      return { ...v, abc, note: 'Classes are set by the nightly job (01:00 IST) from units issued.' };
    }, inm);
  }

  actions(caller: Caller, warehouseId: string | undefined, inm?: string) {
    return this.cached(caller, 'actions', warehouseId, null, async () => {
      const scope = this.scope(caller, warehouseId);
      const [restock, near, recv, floor, counts] = await Promise.all([
        this.deps.restockService.pendingApproval(scope, warehouseId),
        this.deps.stockRollups.nearExpiryBatchCount(scope),
        this.deps.receivingService.counts(caller, warehouseId),
        this.deps.floorService.facts(scope, warehouseId, istDayOf().from),
        this.deps.countsService.kpis(caller, warehouseId),
      ]);
      return {
        items: [
          { key: 'restockPending', label: 'Restock requests to approve', count: restock, deepLink: '/stock/restock-requests?status=PENDING_APPROVAL' },
          { key: 'nearExpiryBatches', label: 'Batches near expiry', count: near, deepLink: '/stock/alerts?type=expiry' },
          { key: 'grnPending', label: 'Receivings awaiting GRN', count: recv.grnPending, deepLink: '/receiving?tab=pending' },
          { key: 'putawayPending', label: 'Put-away tasks open', count: floor.PUTAWAY.open, deepLink: '/putaway/tasks' },
          { key: 'countApprovals', label: 'Counts awaiting approval', count: counts.pendingApproval, deepLink: '/counts?status=PENDING_APPROVAL' },
        ],
      };
    }, inm);
  }

  topMovers(caller: Caller, warehouseId: string | undefined, q: { limit: number }, inm?: string) {
    return this.cached(caller, 'movers', warehouseId, q, async () => ({
      days: 7,
      items: (await this.deps.stockRollups.topMovers(this.scope(caller, warehouseId), q.limit)).map((m) => ({
        variant: { id: m.variantId, sku: m.sku, name: m.name, imageUrl: m.imageUrl },
        warehouseId: m.warehouseId,
        issued: m.issued7d,
        previous: m.issuedPrev7d,
        changePct: delta(m.issued7d, m.issuedPrev7d, 'previous 7 days').pct,
        onHand: m.onHand,
      })),
    }), inm);
  }

  // ── 01.07 / 01.14 ops cards + today's activity ──

  opsCards(caller: Caller, warehouseId: string | undefined, inm?: string) {
    return this.cached(caller, 'ops', warehouseId, null, async () => {
      const scope = this.scope(caller, warehouseId);
      const today = istDayOf();
      const day = ymd(today.day);
      const [gate, floor, orders, daily, docks, ids] = await Promise.all([
        this.deps.gateDashboard.facts(scope),
        this.deps.floorService.facts(scope, warehouseId, today.from),
        this.deps.fulfilmentQueries.orderFacts(scope, warehouseId),
        this.deps.fulfilmentQueries.dailyRows(scope, warehouseId, day, day),
        this.deps.docksService.floorFacts(scope),
        this.ids(scope),
      ]);
      const [snap, near, occupied, bins] = await Promise.all([
        this.deps.stockRollups.snapshot(ids),
        this.deps.stockRollups.nearExpiryBatchCount(scope),
        this.deps.stockRollups.occupiedBins(scope),
        this.deps.storageService.activeBinCount(scope),
      ]);
      const inProgress = ['ALLOCATED', 'ASSIGNED', 'PICKING', 'PACKING', 'QC'].reduce((a, k) => a + (orders.byStatus.get(k) ?? 0), 0);
      const done = daily[0]?.dispatched ?? 0;
      return {
        gate: { inQueue: gate.inQueue, blocked: gate.blocked, atDock: gate.atDock },
        putaway: { done: floor.PUTAWAY.done, pending: floor.PUTAWAY.open },
        pickPack: { inProgress, activePickTasks: orders.activePickTasks, completePct: pct(done, done + inProgress) },
        dock: { inDock: docks.docksInUse, total: docks.activeDoors },
        storage: {
          occupiedPct: pct(occupied, bins),
          occupiedBins: occupied,
          totalBins: bins,
          nearExpiry: near,
          quarantine: [...snap.values()].reduce((a, x) => a + x.quarantined, 0),
        },
        asOf: new Date().toISOString(),
      };
    }, inm);
  }

  todayActivity(caller: Caller, warehouseId: string | undefined, inm?: string) {
    return this.cached(caller, 'today', warehouseId, null, async () => {
      const scope = this.scope(caller, warehouseId);
      const today = istDayOf();
      const day = ymd(today.day);
      const [docs, floor, daily] = await Promise.all([
        this.deps.stockRollups.docsSince(scope, today.from),
        this.deps.floorService.facts(scope, warehouseId, today.from),
        this.deps.fulfilmentQueries.dailyRows(scope, warehouseId, day, day),
      ]);
      return { date: day, receipts: docs.receipts, putaways: floor.PUTAWAY.done, dispatches: daily[0]?.dispatched ?? 0, transfers: docs.transfers };
    }, inm);
  }

  // ── 01.08 SLA ──

  async slaTargets(warehouseId?: string): Promise<SlaTargets> {
    const m = await this.deps.stockSettings.raw([SLA_KEY], warehouseId ?? 'GLOBAL');
    return { ...SLA_DEFAULTS, ...((m.get(SLA_KEY) ?? {}) as Partial<SlaTargets>) };
  }

  async setSlaTargets(caller: Caller, input: Partial<SlaTargets>) {
    const before = await this.slaTargets();
    const after = { ...before, ...input };
    await this.deps.runInTransaction(async (tx) => {
      await this.deps.stockSettings.setRaw(tx, SLA_KEY, after, caller.userId);
      await this.deps.auditService.record(tx, { userId: caller.userId, ip: caller.ip, requestId: caller.requestId }, {
        action: 'sla.targets_updated',
        targetType: 'stock_settings',
        targetId: SLA_KEY,
        before,
        after,
      });
    });
    return after;
  }

  sla(caller: Caller, warehouseId: string | undefined, q: { from?: string; to?: string }, inm?: string) {
    return this.cached(caller, 'sla', warehouseId, q, async () => {
      const r = this.range(q.from, q.to, 7);
      const [rows, t] = await Promise.all([
        this.deps.fulfilmentQueries.dailyRows(this.scope(caller, warehouseId), warehouseId, r.from, r.to),
        this.slaTargets(warehouseId),
      ]);
      const sum = (k: keyof (typeof rows)[number], xs = rows) => xs.reduce((a, x) => a + Number(x[k]), 0);
      const calc = (xs: typeof rows) => ({
        OTIF: pct(sum('onTimeInFull', xs), sum('delivered', xs)),
        ORDER_CYCLE: sum('fulfilled', xs) > 0 ? round1(sum('cycleMinSum', xs) / sum('fulfilled', xs) / 60) : null,
        ON_TIME_DISPATCH: pct(sum('onTimeDispatch', xs), sum('dispatched', xs)),
        DOCK_TO_STOCK: sum('dockToStockCount', xs) > 0 ? round1(sum('dockToStockMinSum', xs) / sum('dockToStockCount', xs) / 60) : null,
      });
      const all = calc(rows);
      const metric = (key: keyof typeof all, label: string, unit: '%' | 'h', target: number, higherIsBetter: boolean) => {
        const actual = all[key];
        return {
          key,
          label,
          unit,
          target,
          actual,
          variance: actual === null ? null : round1(actual - target),
          status: actual === null ? 'NO_DATA' : (higherIsBetter ? actual >= target : actual <= target) ? 'MET' : 'BREACH',
          trend: rows.map((x) => ({ day: ymd(x.day), value: calc([x])[key] })),
        };
      };
      return {
        from: r.from,
        to: r.to,
        metrics: [
          metric('OTIF', 'On time in full', '%', t.otifPct, true),
          metric('ORDER_CYCLE', 'Order cycle time', 'h', t.cycleHours, false),
          metric('ON_TIME_DISPATCH', 'On-time dispatch', '%', t.onTimeDispatchPct, true),
          metric('DOCK_TO_STOCK', 'Dock to stock', 'h', t.dockToStockHours, false),
        ],
        future: ['PICK_ACCURACY'],
      };
    }, inm);
  }

  slaBreaches(caller: Caller, warehouseId: string | undefined, q: { from?: string; to?: string }, inm?: string) {
    return this.cached(caller, 'sla-breaches', warehouseId, q, async () => {
      const r = this.range(q.from, q.to, 7);
      const prevFrom = addDays(r.from, -r.span);
      const rows = await this.deps.fulfilmentQueries.dailyRows(this.scope(caller, warehouseId), warehouseId, prevFrom, r.to);
      const part = (from: string, to: string) => rows.filter((x) => ymd(x.day) >= from && ymd(x.day) <= to);
      const late = (xs: typeof rows) => ({
        dispatch: xs.reduce((a, x) => a + x.dispatched - x.onTimeDispatch, 0),
        delivery: xs.reduce((a, x) => a + x.delivered - x.onTimeDelivery, 0),
      });
      const cur = late(part(r.from, r.to));
      const prev = late(part(prevFrom, addDays(r.from, -1)));
      return {
        from: r.from,
        to: r.to,
        items: [
          { key: 'DELAYED_DISPATCH', label: 'Delayed dispatch', count: cur.dispatch, delta: delta(cur.dispatch, prev.dispatch, 'previous period') },
          { key: 'DELAYED_DELIVERY', label: 'Delayed delivery', count: cur.delivery, delta: delta(cur.delivery, prev.delivery, 'previous period') },
        ],
        future: ['COLD_VAULT_WAIT', 'ROUTE_DIVERGENCE'],
      };
    }, inm);
  }
}
