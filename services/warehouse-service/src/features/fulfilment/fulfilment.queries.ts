import { NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import {
  type Paging,
  csvCell,
  decodeCursor,
  offsetOf,
  toPageResult,
} from '../../middleware/paging.js';
import type { ProcessingFilter, ShipmentHit } from './fulfilment.read.repository.js';
import {
  FULFILMENT_SETTINGS,
  settingProblem,
  type FulfilmentSettingKey,
  type InvoiceAt,
  STAGES,
  STRIP,
  addDays,
  istDay,
  istStart,
  leaveBlock,
  pct,
} from './fulfilment.rules.js';
import { FULFILMENT_KEYS } from './fulfilment.settings.js';

/** D-78 C34: what stands between a shipment and a sealed box. */
const packReadiness = (status: string, held: boolean, boxed: boolean): string => {
  if (held) return 'HOLD';
  if (status === 'PACKING') return boxed ? 'PACKING' : 'READY_TO_PACK';
  if (status === 'QC') return 'IN_QC';
  if (status === 'ALLOCATED' || status === 'ASSIGNED' || status === 'PICKING')
    return 'WAITING_PICK';
  return 'PACKED';
};

/** D-74 01.07 order status donut buckets; null = every other status. */
const MIX_BUCKETS: { key: string; label: string; statuses: readonly string[] | null }[] = [
  { key: 'FULFILLED', label: 'Fulfilled', statuses: ['DELIVERED', 'FULFILLED'] },
  {
    key: 'PROCESSING',
    label: 'Processing',
    statuses: ['RELEASED', 'PICKING', 'PACKING', 'QC', 'READY_TO_DISPATCH'],
  },
  { key: 'ALLOCATED', label: 'Allocated', statuses: ['ALLOCATED', 'ASSIGNED'] },
  { key: 'DISPATCHED', label: 'Dispatched', statuses: ['DISPATCHED', 'OUT_FOR_DELIVERY'] },
  { key: 'OTHERS', label: 'Others', statuses: null },
];
const MIX_KNOWN = new Set(MIX_BUCKETS.flatMap((b) => b.statuses ?? []));

const KPI_TTL = 20;
const avg = (sum: number, n: number) => (n === 0 ? null : Math.round((sum / n) * 10) / 10);
const delta = (now: number | null, before: number | null) =>
  now === null || before === null
    ? null
    : before === 0
      ? null
      : Math.round(((now - before) / before) * 1000) / 10;

/**
 * Fulfilment reads (W3.01 dashboard, W3.07 processing lists, W4.05 reserved stock, badges,
 * readiness, sync status). KPI widgets read the daily counters / indexed counts, cached 20 s
 * (`fresh` bypasses); every widget is its own endpoint.
 */
/** D-67: one drop of a driver trip (see `driverStops`). */
export interface DriverStop {
  shipmentId: string;
  shipmentNo: string;
  orderNo: string | null;
  status: string;
  holdActive: boolean;
  cold: boolean;
  /** The delivery attempt the next visit makes (1 = first). */
  attemptNo: number;
  units: number;
  weightKg: number;
  boxes: number;
  /** Boxes: shipper / logger / seal and the allowed range frozen at packing (D-67 Phase 3). */
  packages: {
    packageId: string;
    boxNo: number;
    packageType: string;
    shipperTag: string | null;
    loggerSerial: string | null;
    sealNo: string | null;
    coolantCount: number;
    tempRange: { minC: number | null; maxC: number | null };
  }[];
  outForDeliveryAt: string | null;
  deliveredAt: string | null;
  customer: { name: string | null; farmName: string | null };
  address: {
    line1: string | null;
    village: string | null;
    mandal: string | null;
    district: string | null;
    pinCode: string | null;
    formatted: string | null;
    lat: number | null;
    lng: number | null;
  };
}

export class FulfilmentQueries {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'fulfilmentReadRepository'
      | 'fulfilmentRepository'
      | 'fulfilmentSettings'
      | 'stockService'
      | 'stockSettings'
      | 'warehousesService'
      | 'docksService'
      | 'storageService'
      | 'redis'
      | 'runInTransaction'
      | 'auditService'
      | 'atpService'
      | 'backordersRepository'
      | 'dispatchService'
      | 'fulfilmentPickingRepository'
      | 'authClient'
      | 'config'
    >,
  ) {}

  /** D-74 header search / invoice hit: shipments by number or order (fulfilment.view scope). */
  async searchShipments(
    caller: Caller,
    f: { q: string } | { orderId: string },
  ): Promise<ShipmentHit[]> {
    const scope = caller.access.scope('fulfilment.view');
    if (scope !== 'ALL' && scope.length === 0) return [];
    if ('q' in f && f.q.trim().length < 3) return [];
    return this.read.searchShipments(scope, 'q' in f ? { q: f.q.trim() } : f, 5);
  }

  private get read() {
    return this.deps.fulfilmentReadRepository;
  }

  scope(caller: Caller, warehouseId?: string) {
    if (warehouseId !== undefined) caller.access.require('fulfilment.view', warehouseId);
    return caller.access.scope('fulfilment.view');
  }

  /** 15 s KPI cache per scope (also D-75 pick & pack dashboard). */
  async cached<T>(
    caller: Caller,
    key: string,
    warehouseId: string | undefined,
    fresh: boolean,
    fn: () => Promise<T>,
  ): Promise<T> {
    const s = this.scope(caller, warehouseId);
    const k = `warehouse:fulfilment:q:${key}:${warehouseId ?? (s === 'ALL' ? 'ALL' : [...s].sort().join(','))}`;
    if (!fresh)
      try {
        const hit = await this.deps.redis.get(k);
        if (hit !== null) return JSON.parse(hit) as T;
      } catch {
        /* cache down → compute */
      }
    const v = await fn();
    try {
      await this.deps.redis.set(k, JSON.stringify(v), 'EX', KPI_TTL);
    } catch {
      /* best effort */
    }
    return v;
  }

  private range(from?: string, to?: string, days = 7) {
    const today = istDay(new Date());
    const t = to ?? today;
    const f = from ?? addDays(t, -(days - 1));
    if (f > t)
      throw new ValidationError([
        { path: 'querystring.from', message: 'must be on or before `to`' },
      ]);
    return { from: f, to: t };
  }

  // ── W3.01 dashboard ──

  async statusStrip(
    caller: Caller,
    warehouseId: string | undefined,
    fresh: boolean,
    channel?: string,
  ) {
    return this.cached(caller, `strip:${channel ?? '-'}`, warehouseId, fresh, async () => {
      const scope = this.scope(caller, warehouseId);
      const [rows, tasks, nav] = await Promise.all([
        this.read.statusCounts(scope, warehouseId, undefined, undefined, channel),
        this.read.activePickTasks(scope, warehouseId),
        this.read.navCounts(scope, warehouseId),
      ]);
      const n = (s: readonly string[]) =>
        rows.filter((r) => s.includes(r.status)).reduce((x, r) => x + r.n, 0);
      // D-78 C42: share of the shipment buckets (exceptions are not shipments → null).
      const all = STRIP.reduce((x, b) => x + n(b.statuses), 0);
      return {
        buckets: [
          ...STRIP.map((b) => ({
            key: b.key,
            label: b.label,
            count: n(b.statuses),
            pct: pct(n(b.statuses), all),
          })),
          { key: 'EXCEPTIONS', label: 'Exceptions', count: nav.openExceptions, pct: null },
        ],
        activePickTasks: tasks,
        trucksInTransit: null,
        onHold: nav.onHold,
        modules: { dispatch: false },
        asOf: new Date().toISOString(),
      };
    });
  }

  async kpis(
    caller: Caller,
    warehouseId: string | undefined,
    fresh: boolean,
    from?: string,
    to?: string,
  ) {
    const period = from === undefined && to === undefined ? null : this.range(from, to, 7);
    const span =
      period === null
        ? 0
        : Math.round(
            (istStart(period.to).getTime() - istStart(period.from).getTime()) / 86_400_000,
          ) + 1;
    if (span > 92)
      throw new ValidationError([{ path: 'querystring.from', message: 'at most 92 days' }]);
    const key = period === null ? 'kpis' : `kpis:${period.from}:${period.to}`;
    return this.cached(caller, key, warehouseId, fresh, async () => {
      const scope = this.scope(caller, warehouseId);
      const today = istDay(new Date());
      const rows = await this.read.daily(scope, warehouseId, addDays(today, -13), today);
      const prows =
        period === null
          ? []
          : await this.read.daily(scope, warehouseId, addDays(period.from, -span), period.to);
      const psum = (a: string, b: string, f: (r: (typeof prows)[number]) => number) =>
        prows
          .filter((r) => {
            const d = r.day.toISOString().slice(0, 10);
            return d >= a && d <= b;
          })
          .reduce((n, r) => n + f(r), 0);
      const block = (a: string, b: string) => {
        const dispatched = psum(a, b, (r) => r.dispatched);
        return {
          received: psum(a, b, (r) => r.received),
          dispatched,
          onTimeDispatchPct: pct(
            psum(a, b, (r) => r.onTimeDispatch),
            dispatched,
          ),
          avgCycleMinutes: avg(
            psum(a, b, (r) => r.cycleMinSum),
            dispatched,
          ),
        };
      };
      const cur = period === null ? null : block(period.from, period.to);
      const prev =
        period === null ? null : block(addDays(period.from, -span), addDays(period.from, -1));
      const day = (d: string) => rows.find((r) => r.day.toISOString().slice(0, 10) === d);
      const sum = (from: string, to: string, f: (r: (typeof rows)[number]) => number) =>
        rows
          .filter((r) => {
            const d = r.day.toISOString().slice(0, 10);
            return d >= from && d <= to;
          })
          .reduce((n, r) => n + f(r), 0);
      const t = day(today);
      const y = day(addDays(today, -1));
      const last7 = { from: addDays(today, -6), to: today };
      const prev7 = { from: addDays(today, -13), to: addDays(today, -7) };
      const cyc = (r: { from: string; to: string }) =>
        avg(
          sum(r.from, r.to, (x) => x.cycleMinSum),
          sum(r.from, r.to, (x) => x.dispatched),
        );
      const onTime = (r: typeof t) =>
        r === undefined ? null : pct(r.onTimeDispatch, r.dispatched);
      const nav = await this.read.navCounts(scope, warehouseId);
      return {
        ordersReceived: {
          today: t?.received ?? 0,
          yesterday: y?.received ?? 0,
          change: delta(t?.received ?? 0, y?.received ?? 0),
        },
        dispatched: {
          today: t?.dispatched ?? 0,
          yesterday: y?.dispatched ?? 0,
          change: delta(t?.dispatched ?? 0, y?.dispatched ?? 0),
        },
        onTimeDispatchPct: {
          today: onTime(t),
          yesterday: onTime(y),
          change: delta(onTime(t), onTime(y)),
        },
        avgCycleMinutes: {
          last7Days: cyc(last7),
          previous7Days: cyc(prev7),
          change: delta(cyc(last7), cyc(prev7)),
        },
        openExceptions: {
          now: nav.openExceptions,
          openedToday: t?.exceptionsOpened ?? 0,
          openedYesterday: y?.exceptionsOpened ?? 0,
        },
        /** D-74: totals of [from, to] vs the previous period of equal length (only with from / to). */
        period:
          period === null || cur === null || prev === null
            ? null
            : {
                from: period.from,
                to: period.to,
                ...cur,
                previous: prev,
                change: {
                  received: delta(cur.received, prev.received),
                  dispatched: delta(cur.dispatched, prev.dispatched),
                  onTimeDispatchPct: delta(cur.onTimeDispatchPct, prev.onTimeDispatchPct),
                  avgCycleMinutes: delta(cur.avgCycleMinutes, prev.avgCycleMinutes),
                },
              },
        asOf: new Date().toISOString(),
      };
    });
  }

  async trend(caller: Caller, warehouseId: string | undefined, from?: string, to?: string) {
    const scope = this.scope(caller, warehouseId);
    const r = this.range(from, to, 7);
    const span =
      Math.round((istStart(r.to).getTime() - istStart(r.from).getTime()) / 86_400_000) + 1;
    if (span > 92)
      throw new ValidationError([{ path: 'querystring.from', message: 'at most 92 days' }]);
    const rows = await this.read.daily(scope, warehouseId, addDays(r.from, -span), r.to);
    const days = Array.from({ length: span }, (_, i) => addDays(r.from, i));
    const at = (d: string) => rows.find((x) => x.day.toISOString().slice(0, 10) === d);
    const series = days.map((d) => ({
      day: d,
      orders: at(d)?.received ?? 0,
      fulfilled: at(d)?.dispatched ?? 0,
    }));
    const prev = Array.from({ length: span }, (_, i) => addDays(r.from, i - span)).reduce(
      (n, d) => n + (at(d)?.dispatched ?? 0),
      0,
    );
    const cur = series.reduce((n, x) => n + x.fulfilled, 0);
    const cyc = days.reduce((n, d) => n + (at(d)?.cycleMinSum ?? 0), 0);
    return {
      from: r.from,
      to: r.to,
      series,
      totals: { orders: series.reduce((n, x) => n + x.orders, 0), fulfilled: cur },
      changePct: delta(cur, prev),
      meanTurnaroundMinutes: avg(cyc, cur),
      asOf: new Date().toISOString(),
    };
  }

  async fulfilmentRate(
    caller: Caller,
    warehouseId: string | undefined,
    from?: string,
    to?: string,
  ) {
    const scope = this.scope(caller, warehouseId);
    const r = this.range(from, to, 7);
    const s = await this.deps.fulfilmentSettings.all(warehouseId);
    const k = await this.read.fulfilmentRate(
      scope,
      warehouseId,
      istStart(r.from),
      new Date(istStart(r.to).getTime() + 86_400_000),
      s['fulfilment.onTimeWindowHours'],
      s['fulfilment.graceHours'],
    );
    return {
      from: r.from,
      to: r.to,
      ratePct: pct(k.onTime, k.due),
      due: k.due,
      onTime: k.onTime,
      segments: {
        withinWindow: k.withinWindow,
        bufferPickDelay: k.bufferDelay,
        critical: k.critical,
        late: k.late,
      },
      windowHours: s['fulfilment.onTimeWindowHours'],
      graceHours: s['fulfilment.graceHours'],
    };
  }

  async statusMix(
    caller: Caller,
    warehouseId: string | undefined,
    from?: string,
    to?: string,
    channel?: string,
  ) {
    const scope = this.scope(caller, warehouseId);
    const r = this.range(from, to, 30);
    const rows = await this.read.statusCounts(
      scope,
      warehouseId,
      istStart(r.from),
      new Date(istStart(r.to).getTime() + 86_400_000),
      channel,
    );
    const total = rows.reduce((n, x) => n + x.n, 0);
    return {
      from: r.from,
      to: r.to,
      total,
      slices: [
        ...STRIP.map((b) => {
          const n = rows
            .filter((x) => b.statuses.includes(x.status as never))
            .reduce((a, x) => a + x.n, 0);
          return { key: b.key, label: b.label, count: n, pct: pct(n, total) };
        }),
        ...['CANCELLED', 'DELIVERY_FAILED', 'RETURNED_TO_WAREHOUSE'].map((st) => {
          const n = rows.find((x) => x.status === st)?.n ?? 0;
          return {
            key: st,
            label: st.replaceAll('_', ' ').toLowerCase(),
            count: n,
            pct: pct(n, total),
          };
        }),
      ],
      /** D-74 01.07 donut: Fulfilled / Processing / Allocated / Dispatched / Others. */
      buckets: MIX_BUCKETS.map((b) => {
        const n = rows
          .filter((x) =>
            b.statuses === null ? !MIX_KNOWN.has(x.status) : b.statuses.includes(x.status),
          )
          .reduce((a, x) => a + x.n, 0);
        return { key: b.key, label: b.label, count: n, pct: pct(n, total) };
      }),
    };
  }

  async recentOrders(
    caller: Caller,
    warehouseId: string | undefined,
    limit: number,
    channel?: string,
  ) {
    const scope = this.scope(caller, warehouseId);
    const rows = await this.read.recentShipments(scope, warehouseId, limit, channel);
    const names = new Map(
      (
        await this.deps.warehousesService.findMany([...new Set(rows.map((r) => r.warehouseId))])
      ).map((w) => [w.id, w]),
    );
    const [nav, routes] = await Promise.all([
      this.read.statusCounts(scope, warehouseId, undefined, undefined, channel),
      this.deps.dispatchService.routeNames(
        rows.flatMap((r) => (r.routeId === null ? [] : [r.routeId])),
      ),
    ]);
    return {
      activeCount: nav
        .filter((x) =>
          [
            'RELEASED',
            'ALLOCATED',
            'ASSIGNED',
            'PICKING',
            'PACKING',
            'QC',
            'READY_TO_DISPATCH',
          ].includes(x.status),
        )
        .reduce((n, x) => n + x.n, 0),
      items: rows.map((r) => ({
        shipmentId: r.id,
        shipmentNo: r.shipmentNo,
        orderId: r.orderId,
        orderNo: r.orderNo,
        customer: r.farmName ?? r.customerName,
        warehouse: names.get(r.warehouseId)?.code ?? null,
        status: r.status,
        eta: r.slaDueAt,
        route: r.routeId === null ? null : { id: r.routeId, name: routes.get(r.routeId) ?? null },
        routeName: r.routeId === null ? null : (routes.get(r.routeId) ?? null),
        itemsSummary: { skuCount: r.lineCount, weightKg: Number(r.weightKg.toFixed(3)) },
      })),
    };
  }

  async warehousePerformance(
    caller: Caller,
    from?: string,
    to?: string,
    groupBy: 'warehouse' | 'type' = 'warehouse',
  ) {
    const scope = caller.access.scope('fulfilment.view');
    const r = this.range(from, to, 7);
    const rows = await this.read.warehousePerformance(scope, r.from, r.to);
    const whs = new Map(
      (await this.deps.warehousesService.findMany(rows.map((x) => x.warehouseId))).map((w) => [
        w.id,
        w,
      ]),
    );
    const items = rows.map((x) => ({
      warehouseId: x.warehouseId,
      code: whs.get(x.warehouseId)?.code ?? null,
      name: whs.get(x.warehouseId)?.name ?? null,
      type: whs.get(x.warehouseId)?.type ?? null,
      received: x.received,
      dispatched: x.dispatched,
      fulfilled: x.fulfilled,
      onTimePct: pct(x.onTimeDispatch, x.dispatched),
      avgCycleMinutes: avg(x.cycleMinSum, x.dispatched),
      /** D-74 01.08: on time and in full ÷ delivered. */
      otifPct: x.delivered === 0 ? null : pct(x.onTimeInFull, x.delivered),
      cycleHours: x.dispatched === 0 ? null : Math.round(x.cycleMinSum / x.dispatched / 6) / 10,
      activeOrders: x.open,
      open: x.open,
      openExceptions: x.openExceptions,
    }));
    if (groupBy === 'warehouse') return { from: r.from, to: r.to, groupBy, items };
    const byType = new Map<string, typeof items>();
    for (const i of items)
      byType.set(i.type ?? 'UNKNOWN', [...(byType.get(i.type ?? 'UNKNOWN') ?? []), i]);
    return {
      from: r.from,
      to: r.to,
      groupBy,
      items: [...byType].map(([type, xs]) => ({
        type,
        warehouses: xs.length,
        received: xs.reduce((n, x) => n + x.received, 0),
        dispatched: xs.reduce((n, x) => n + x.dispatched, 0),
        open: xs.reduce((n, x) => n + x.open, 0),
        openExceptions: xs.reduce((n, x) => n + x.openExceptions, 0),
      })),
    };
  }

  async opsStatus(caller: Caller, warehouseId: string | undefined) {
    const scope = this.scope(caller, warehouseId);
    const ids = warehouseId === undefined ? scope : [warehouseId];
    const [floor, s, trucksInTransit] = await Promise.all([
      this.deps.docksService.floorFacts(ids),
      this.deps.fulfilmentSettings.all(warehouseId),
      this.deps.dispatchService.tripsDeparted(ids),
    ]);
    return {
      activeDocks: floor.docksInUse,
      dockDoors: floor.activeDoors,
      trucksInTransit,
      vehicleChecksPending: null,
      refreshAfterSec: s['fulfilment.refreshAfterSec'],
      modules: { dispatch: false },
      asOf: new Date().toISOString(),
    };
  }

  /** D-74 dashboards: live shipment counts per status + active pick tasks + nav counts. */
  async orderFacts(scope: 'ALL' | readonly string[], warehouseId?: string) {
    const [rows, tasks, nav] = await Promise.all([
      this.read.statusCounts(scope, warehouseId),
      this.read.activePickTasks(scope, warehouseId),
      this.read.navCounts(scope, warehouseId),
    ]);
    return { byStatus: new Map(rows.map((r) => [r.status, r.n])), activePickTasks: tasks, ...nav };
  }

  /** D-74 dashboards: fulfilment daily rows (SLA, dock-to-stock, activity). */
  async dailyRows(
    scope: 'ALL' | readonly string[],
    warehouseId: string | undefined,
    from: string,
    to: string,
  ) {
    return await this.read.daily(scope, warehouseId, from, to);
  }

  async syncStatus() {
    const lag = await this.read.outboxLag();
    return {
      eventsPending: lag.pending,
      oldestPendingAgeSec:
        lag.oldestAt === null ? 0 : Math.round((Date.now() - lag.oldestAt.getTime()) / 1000),
      healthy:
        lag.pending < 100 &&
        (lag.oldestAt === null || Date.now() - lag.oldestAt.getTime() < 60_000),
      storefrontPublishedAt: await this.deps.atpService.storefrontPublishedAt(),
      asOf: new Date().toISOString(),
    };
  }

  // ── W3.07 processing ──

  async processingCounts(
    caller: Caller,
    warehouseId: string | undefined,
    date: string | undefined,
  ) {
    const scope = this.scope(caller, warehouseId);
    const rows = await this.read.statusCounts(scope, warehouseId);
    const batch = await this.deps.fulfilmentRepository.openPickBatch(
      warehouseId === undefined ? scope : [warehouseId],
    );
    return {
      date: date ?? istDay(new Date()),
      tabs: Object.entries(STAGES).map(([key, statuses]) => ({
        key,
        count: rows
          .filter((r) => statuses.includes(r.status as never))
          .reduce((n, r) => n + r.n, 0),
      })),
      liveBatch:
        batch === null
          ? null
          : { id: batch.id, batchNo: batch.batchNo, createdAt: batch.createdAt },
    };
  }

  async processing(caller: Caller, f: ProcessingFilter, p: Paging) {
    const scope = this.scope(caller, f.warehouseId);
    const statuses = STAGES[f.stage ?? 'all'];
    if (statuses === undefined)
      throw new ValidationError([{ path: 'querystring.stage', message: 'unknown stage' }]);
    const offset = offsetOf(p);
    const [rows, total] = await Promise.all([
      this.read.processing(
        scope,
        f,
        statuses,
        { limit: p.limit, offset, after: decodeCursor(p.cursor) },
        this.deps.config.EWAY_BILL_THRESHOLD_PAISE,
      ),
      offset === null ? Promise.resolve(undefined) : this.read.processingCount(scope, f, statuses),
    ]);
    const page = toPageResult(rows, p, (r) => [r.slaDueAt?.toISOString() ?? null, r.id], total);
    const whs = new Map(
      (
        await this.deps.warehousesService.findMany([
          ...new Set(page.items.map((r) => r.warehouseId)),
        ])
      ).map((w) => [w.id, w]),
    );
    const ids = page.items.map((r) => r.id);
    const invoiceAt = new Map<string, InvoiceAt>();
    for (const id of whs.keys())
      invoiceAt.set(id, await this.deps.fulfilmentSettings.get('fulfilment.invoiceAt', id));
    const [routes, bins, names] = await Promise.all([
      this.deps.dispatchService.routeNames(
        page.items.flatMap((r) => (r.routeId === null ? [] : [r.routeId])),
      ),
      this.deps.fulfilmentPickingRepository.binsOfShipments(ids),
      this.deps.authClient
        .contacts(
          page.items.flatMap((r) =>
            [r.assigneeUserId, r.packerId].filter((x): x is string => x !== null),
          ),
        )
        .catch(() => new Map<string, { fullName: string | null }>()),
    ]);
    // D-75 06.02: zones still to visit (open allocation bins).
    const locs = await this.deps.storageService.binLocations(bins.map((b) => b.binId));
    const zoneCodes = new Map<string, string[]>();
    for (const b of bins) {
      const code = locs.get(b.binId)?.zoneCode;
      const list = zoneCodes.get(b.shipmentId) ?? [];
      if (code !== undefined && !list.includes(code)) list.push(code);
      zoneCodes.set(b.shipmentId, list);
    }
    const now = Date.now();
    return {
      ...page,
      items: page.items.map((r) => ({
        shipmentId: r.id,
        shipmentNo: r.shipmentNo,
        orderId: r.orderId,
        orderNo: r.orderNo,
        routeName: r.routeId === null ? null : (routes.get(r.routeId) ?? null),
        skuCount: r.lineCount,
        totalKg: Number(r.weightKg.toFixed(3)),
        /** SLA due time (dispatch promise). */
        eta: r.slaDueAt,
        customer: { name: r.farmName ?? r.customerName, segment: r.segment },
        warehouse: { id: r.warehouseId, code: whs.get(r.warehouseId)?.code ?? null },
        status: r.status,
        priority: r.priority,
        holdActive: r.holdActive,
        atRisk: r.atRisk || (r.slaDueAt !== null && r.slaDueAt.getTime() < now),
        slaDueAt: r.slaDueAt,
        items: r.lineCount,
        units: r.unitCount,
        weightKg: Number(r.weightKg.toFixed(3)),
        progress: {
          ordered: r.ordered,
          allocated: r.allocated,
          picked: r.picked,
          packed: r.packed,
        },
        operator: r.assigneeUserId === null ? null : { userId: r.assigneeUserId },
        assigneeName:
          r.assigneeUserId === null ? null : (names.get(r.assigneeUserId)?.fullName ?? null),
        coldRequired: r.coldRequired,
        zoneCodes: (zoneCodes.get(r.id) ?? []).sort(),
        packs: r.unitCount,
        packer:
          r.packerId === null
            ? null
            : { id: r.packerId, name: names.get(r.packerId)?.fullName ?? null },
        priorityBand:
          r.atRisk || (r.slaDueAt !== null && r.slaDueAt.getTime() < now)
            ? 'URGENT'
            : r.priority === 'PRIORITY'
              ? 'HIGH'
              : 'STANDARD',
        packReadiness: packReadiness(r.status, r.holdActive, r.packerId !== null),
        taskId: r.taskId,
        pickBatchId: r.pickBatchId,
        stagingAreaId: r.stagingAreaId,
        invoiceNo: r.invoiceDocNo,
        /** D-84: why it cannot leave yet (the IRN is only known on the documents page). */
        blockReason:
          leaveBlock(r, invoiceAt.get(r.warehouseId) ?? 'CONFIRMATION', {
            eway: r.ewayMissing,
            irn: false,
          })?.message ?? null,
      })),
    };
  }

  /** 01.10 orders export (same filters as the processing list), streamed, ≤ 50,000 rows. */
  async *ordersCsv(caller: Caller, f: ProcessingFilter) {
    yield 'Shipment,Order,Customer,Warehouse,Status,Priority,Route,SKUs,Units,Kg,ETA,At risk\n';
    let cursor: string | undefined;
    for (let i = 0; i < 50; i += 1) {
      const page = await this.processing(caller, f, {
        limit: 1000,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const r of page.items)
        yield `${[r.shipmentNo, r.orderNo, r.customer.name, r.warehouse.code, r.status, r.priority, r.routeName, r.skuCount, r.units, r.totalKg, r.eta?.toISOString(), r.atRisk ? 'yes' : 'no'].map(csvCell).join(',')}\n`;
      if (page.nextCursor === null) return;
      cursor = page.nextCursor;
    }
  }

  async processingKpis(
    caller: Caller,
    warehouseId: string | undefined,
    date: string | undefined,
    fresh: boolean,
  ) {
    return this.cached(caller, `proc-kpis:${date ?? ''}`, warehouseId, fresh, async () => {
      const scope = this.scope(caller, warehouseId);
      const day = date ?? istDay(new Date());
      const end = new Date(new Date(`${istDay(new Date())}T00:00:00+05:30`).getTime() + 86_400_000);
      const [rows, s, staged, floor, qcHolds, queue] = await Promise.all([
        this.read.daily(scope, warehouseId, day, day),
        this.deps.fulfilmentSettings.all(warehouseId),
        this.read.stagedPallets(scope, warehouseId),
        this.deps.docksService.floorFacts(warehouseId === undefined ? scope : [warehouseId]),
        this.read.qcHolds(scope, warehouseId),
        this.read.queueCounts(scope, warehouseId, end),
      ]);
      const d = rows[0];
      const sum = (st: readonly string[], k: 'n' | 'cold' | 'dueToday' | 'priorityDueToday') =>
        queue.filter((r) => st.includes(r.status)).reduce((n, r) => n + r[k], 0);
      const PICK = ['ALLOCATED', 'ASSIGNED', 'PICKING'];
      const velocity = avg(d?.pickToPackMinSum ?? 0, d?.pickToPackCount ?? 0);
      return {
        date: day,
        pickingVelocity: {
          avgMinutes: velocity,
          targetMinutes: s['fulfilment.pickTargetMin'],
          onTarget: velocity === null ? null : velocity <= s['fulfilment.pickTargetMin'],
        },
        stagingBayLoad: {
          stagedPallets: staged,
          capacityPallets: floor.stagingCapacityPallets,
          pct: pct(staged, floor.stagingCapacityPallets),
        },
        qcFirstPass: {
          pct: pct(d?.qcFirst ?? 0, d?.qcTotal ?? 0),
          passed: d?.qcFirst ?? 0,
          checked: d?.qcTotal ?? 0,
          holds: qcHolds,
        },
        // D-75 06.02 pick queue / 06.38 pack queue cards (live).
        queue: {
          assigned: sum(['ASSIGNED'], 'n'),
          priorityDueToday: sum(PICK, 'priorityDueToday'),
          cold: sum(PICK, 'cold'),
          ready: sum(['READY_TO_DISPATCH'], 'n'),
        },
        packing: {
          awaiting: sum(['PACKING'], 'n'),
          cold: sum(['PACKING'], 'cold'),
          normal: sum(['PACKING'], 'n') - sum(['PACKING'], 'cold'),
          dueToday: sum(['PACKING'], 'dueToday'),
        },
        asOf: new Date().toISOString(),
      };
    });
  }

  // ── W4.05 reserved stock ──

  async reservedKpis(caller: Caller, warehouseId: string | undefined, fresh: boolean) {
    return this.cached(caller, 'reserved', warehouseId, fresh, async () => {
      const scope = this.scope(caller, warehouseId);
      const [k, policy] = await Promise.all([
        this.read.reservedKpis(scope, warehouseId),
        this.deps.stockSettings.get('stock.releasePolicy', warehouseId),
      ]);
      return {
        reservedPacks: k.reserved + k.picked,
        allocatedPacks: k.reserved,
        pickedPacks: k.picked,
        notAllocatedPacks: k.unallocated,
        reservedBatches: k.batches,
        releasePolicy: policy,
        asOf: new Date().toISOString(),
      };
    });
  }

  async reservations(
    caller: Caller,
    f: {
      tab: 'active' | 'picked' | 'released';
      warehouseId?: string;
      variantId?: string;
      q?: string;
    },
    p: Paging,
  ) {
    const scope = this.scope(caller, f.warehouseId);
    const offset = offsetOf(p);
    const rows = await this.read.reservations(scope, f, {
      limit: p.limit,
      offset,
      after: decodeCursor(p.cursor),
    });
    const page = toPageResult(rows, p, (r) => [r.id]);
    const [bins, whRows] = await Promise.all([
      this.deps.storageService.binLocations(
        page.items.flatMap((r) => (r.binId === null ? [] : [r.binId])),
      ),
      this.deps.warehousesService.findMany([...new Set(page.items.map((r) => r.warehouseId))]),
    ]);
    const whs = new Map(whRows.map((w) => [w.id, { id: w.id, name: w.name }]));
    const notAllocated =
      f.tab === 'active' && p.cursor === undefined && (p.page ?? 1) === 1
        ? await this.read.unallocatedDemand(scope, f, 50)
        : [];
    return {
      ...page,
      items: page.items.map((r) => ({
        allocationId: r.id,
        shipmentId: r.shipmentId,
        shipmentNo: r.shipmentNo,
        orderId: r.orderId,
        orderNo: r.orderNo,
        customer: r.customerName,
        warehouseId: r.warehouseId,
        warehouse: whs.get(r.warehouseId) ?? { id: r.warehouseId, name: null },
        variantId: r.variantId,
        sku: r.sku,
        productName: r.productName,
        batch: {
          id: r.batchId,
          batchNo: r.batchNo,
          expiryDate: r.expiryDate?.toISOString().slice(0, 10) ?? null,
        },
        bin: r.binId === null ? null : { id: r.binId, code: bins.get(r.binId)?.binCode ?? null },
        qty: r.qty,
        pickedQty: r.pickedQty,
        status: r.status,
        heldOrder: r.soft,
        isFefo: r.isFefo,
        reservedAt: r.createdAt,
        releasedAt: r.releasedAt,
        releaseReason: r.releaseReason,
        shipmentStatus: r.shipmentStatus,
      })),
      notAllocated: notAllocated.map((d) => ({
        ...d,
        batch: null,
        bin: null,
        label: 'Not allocated',
      })),
    };
  }

  async reservation(caller: Caller, allocationId: string) {
    const a = await this.deps.fulfilmentRepository.allocation(allocationId);
    if (a === null) throw new NotFoundError('Reservation');
    caller.access.require('fulfilment.view', a.warehouseId);
    const s = await this.deps.fulfilmentRepository.shipment(a.shipmentId);
    const bins = await this.deps.storageService.binLocations(a.binId === null ? [] : [a.binId]);
    return {
      ...a,
      bin: a.binId === null ? null : (bins.get(a.binId) ?? null),
      shipment:
        s === null
          ? null
          : {
              id: s.id,
              shipmentNo: s.shipmentNo,
              status: s.status,
              orderId: s.orderId,
              slaDueAt: s.slaDueAt,
            },
    };
  }

  // ── for the dispatch module (W3.08 / W3.19) ──

  /** Shipments with their order facts (staff screens; caller checked by the dispatch module). */
  /**
   * D-67 driver app: one drop per shipment (who, where, boxes, attempt), batched (3 queries for
   * any number of stops). The receiver phone is not here (only while a stop is active, Phase 4).
   */
  async driverStops(ids: readonly string[]): Promise<Map<string, DriverStop>> {
    const repo = this.deps.fulfilmentRepository;
    const rows = await repo.shipmentsByIds(ids);
    const [orders, packages] = await Promise.all([
      repo.dropOrders(rows.map((s) => s.orderId)),
      repo.packagesOf(rows.map((s) => s.id)),
    ]);
    const dec = (v: { toString(): string } | null) => (v === null ? null : Number(v.toString()));
    const byOrder = new Map(orders.map((o) => [o.orderId, o] as const));
    return new Map(
      rows.map((s) => {
        const o = byOrder.get(s.orderId);
        const ship = (o?.shipTo ?? {}) as Record<string, unknown>;
        const text = (k: string) => (typeof ship[k] === 'string' ? ship[k] : null);
        return [
          s.id,
          {
            shipmentId: s.id,
            shipmentNo: s.shipmentNo,
            orderNo: o?.orderNo ?? null,
            status: s.status,
            holdActive: s.holdActive,
            cold: s.coldRequired,
            attemptNo: s.deliveryAttempts + 1,
            units: s.unitCount,
            weightKg: Number(s.weightKg.toFixed(3)),
            boxes: packages.filter((p) => p.shipmentId === s.id).length,
            packages: packages
              .filter((p) => p.shipmentId === s.id)
              .map((p) => ({
                packageId: p.id,
                boxNo: p.boxNo,
                packageType: p.packageType,
                shipperTag: p.shipperTag,
                loggerSerial: p.loggerSerial,
                sealNo: p.sealNo,
                coolantCount: p.coolantCount,
                tempRange: { minC: dec(p.tempMinC), maxC: dec(p.tempMaxC) },
              })),
            outForDeliveryAt: s.outForDeliveryAt?.toISOString() ?? null,
            deliveredAt: s.deliveredAt?.toISOString() ?? null,
            customer: { name: o?.customerName ?? null, farmName: o?.farmName ?? null },
            address: {
              line1: text('line1'),
              village: text('village'),
              mandal: text('mandal'),
              district: o?.district ?? text('district'),
              pinCode: o?.pinCode ?? text('pinCode'),
              formatted: text('formatted'),
              lat: o?.latitude == null ? null : Number(o.latitude.toString()),
              lng: o?.longitude == null ? null : Number(o.longitude.toString()),
            },
          },
        ] as const;
      }),
    );
  }

  /**
   * D-67 stop detail: every line with its product facts and the batches / expiry packed for it;
   * the receiver's phone only while the shipment is out for delivery (PII).
   */
  async driverStopDetail(shipmentId: string) {
    const repo = this.deps.fulfilmentRepository;
    const s = await repo.shipment(shipmentId);
    if (s === null) throw new NotFoundError('Shipment');
    const [order, allocations, variants] = await Promise.all([
      repo.order(s.orderId),
      repo.allocations(s.id),
      this.deps.stockService.variantRows(s.lines.map((l) => l.variantId)),
    ]);
    const lots = allocations.filter((a) => a.status !== 'RELEASED');
    const batches = await this.deps.stockService.batchRows([
      ...new Set(lots.map((a) => a.batchId)),
    ]);
    const byVariant = new Map(variants.map((v) => [v.variantId, v] as const));
    const byBatch = new Map(batches.map((b) => [b.id, b] as const));
    return {
      receiver: {
        name: order?.customerName ?? null,
        farmName: order?.farmName ?? null,
        phone: s.status === 'OUT_FOR_DELIVERY' ? (order?.customerPhone ?? null) : null,
      },
      lines: s.lines
        .filter((l) => l.dispatchedQty > 0 || l.packedQty > 0)
        .map((l) => {
          const v = byVariant.get(l.variantId);
          return {
            lineNo: l.lineNo,
            variantId: l.variantId,
            name: v?.name ?? null,
            packLabel: v?.packLabel ?? null,
            imageUrl: v?.imageUrl ?? null,
            qty: l.dispatchedQty > 0 ? l.dispatchedQty : l.packedQty,
            rxRequired: v?.isPrescriptionRequired ?? false,
            temperatureClass: v?.temperatureClass ?? null,
            lots: lots
              .filter((a) => a.lineNo === l.lineNo)
              .map((a) => {
                const b = byBatch.get(a.batchId);
                return {
                  batchNo: b?.batchNo ?? null,
                  expiry: b?.expiryDate?.toISOString().slice(0, 10) ?? null,
                  qty: a.qty,
                };
              }),
          };
        }),
    };
  }

  /** D-67 scan: a shipment number → its id (null = not a shipment). */
  async shipmentIdByNo(shipmentNo: string): Promise<string | null> {
    return (await this.deps.fulfilmentRepository.shipmentByNo(shipmentNo))?.id ?? null;
  }

  async shipmentFacts(ids: readonly string[]) {
    const rows = await this.deps.fulfilmentRepository.shipmentsByIds(ids);
    const orders = new Map(
      (await this.deps.fulfilmentRepository.ordersByIds(rows.map((s) => s.orderId))).map((o) => [
        o.orderId,
        o,
      ]),
    );
    return rows.map((s) => {
      const o = orders.get(s.orderId) ?? null;
      const ship = (o?.shipTo ?? {}) as Record<string, unknown>;
      return {
        id: s.id,
        shipmentNo: s.shipmentNo,
        orderId: s.orderId,
        orderNo: o?.orderNo ?? null,
        warehouseId: s.warehouseId,
        status: s.status,
        isBulk: s.isBulk,
        holdActive: s.holdActive,
        /** D-67: cold-chain lines on board (the driver and vehicle must be cold-eligible). */
        coldRequired: s.coldRequired,
        weightKg: Number(s.weightKg.toFixed(3)),
        value: s.value.toFixed(2),
        units: s.lines.reduce((n, l) => n + l.qty - l.cancelledQty, 0),
        palletCount: s.palletCount,
        slaDueAt: s.slaDueAt,
        stagedAt: s.stagedAt,
        dispatchedAt: s.dispatchedAt,
        outForDeliveryAt: s.outForDeliveryAt,
        deliveredAt: s.deliveredAt,
        stagingAreaId: s.stagingAreaId,
        dispatcherId: s.dispatcherId,
        handoverChecks: s.handoverChecks,
        routeId: s.routeId,
        dockBookingId: s.dockBookingId,
        /** D-75 re-delivery slot (DELIVERY_FAILED + REATTEMPT decision). */
        rescheduledFor: s.rescheduledFor,
        rescheduledUntil: s.rescheduledUntil,
        deliveryAttempts: s.deliveryAttempts,
        customer: {
          name: o?.customerName ?? null,
          farmName: o?.farmName ?? null,
          phone: o?.customerPhone ?? null,
        },
        destination: {
          district: o?.district ?? null,
          pinCode: o?.pinCode ?? null,
          formatted: (ship.formatted as string | undefined) ?? null,
          lat: o?.latitude == null ? null : Number(o.latitude.toString()),
          lng: o?.longitude == null ? null : Number(o.longitude.toString()),
        },
      };
    });
  }

  async shipmentPage(
    caller: Caller,
    f: {
      statuses: readonly string[];
      q?: string;
      warehouseId?: string;
      customerId?: string;
      from?: string;
      to?: string;
      bulk?: boolean;
      directToFarm?: boolean;
      ids?: readonly string[];
      excludeIds?: readonly string[];
      redelivery?: boolean;
      channel?: string;
      priority?: string;
      zone?: string;
    },
    p: Paging,
  ) {
    const scope = this.scope(caller, f.warehouseId);
    const offset = offsetOf(p);
    const { from, to, ...rest } = f;
    const filter = {
      ...rest,
      ...(from === undefined ? {} : { from: istStart(from) }),
      ...(to === undefined ? {} : { to: new Date(istStart(to).getTime() + 86_400_000) }),
    };
    const [rows, total] = await Promise.all([
      this.read.shipmentList(scope, filter, {
        limit: p.limit,
        offset,
        after: decodeCursor(p.cursor),
      }),
      offset === null ? Promise.resolve(undefined) : this.read.shipmentListCount(scope, filter),
    ]);
    return toPageResult(rows, p, (r) => [r.id], total);
  }

  /** W3.12: routed share + orders per rule in a period (GLOBAL facts for the routing engine). */
  routedStats(from: Date, to: Date) {
    return this.read.routedStats(from, to);
  }

  /** W3.12 node load: open shipments and today's released / dispatched per warehouse. */
  async nodeCounts() {
    const rows = await this.read.nodeCounts(
      ['RELEASED', 'ALLOCATED', 'ASSIGNED', 'PICKING', 'PACKING', 'QC', 'READY_TO_DISPATCH'],
      istStart(istDay(new Date())),
    );
    return new Map(rows.map((r) => [r.warehouseId, r]));
  }

  bulkCounts(caller: Caller, warehouseId: string | undefined) {
    return this.read.bulkCounts(
      this.scope(caller, warehouseId),
      warehouseId,
      istStart(istDay(new Date())),
    );
  }

  // ── badges, readiness ──

  async navCounts(caller: Caller, warehouseId?: string) {
    const scope = this.scope(caller, warehouseId);
    const [r, bo] = await Promise.all([
      this.read.navCounts(scope, warehouseId),
      this.deps.backordersRepository.counts(scope, warehouseId),
    ]);
    return { ...r, backorders: bo.find((b) => b.status === 'OPEN')?.n ?? 0 };
  }

  /** Readiness score (W4.00): % of open released demand coverable now from eligible stock. */
  async readiness(scope: 'ALL' | readonly string[], warehouseId?: string) {
    const [r, s] = await Promise.all([
      this.read.readiness(scope, warehouseId),
      this.deps.fulfilmentSettings.get('fulfilment.readinessBands', warehouseId),
    ]);
    const base = r.demand + r.allocated;
    const score = base === 0 ? 100 : Math.round(((r.allocated + r.covered) / base) * 1000) / 10;
    return {
      score,
      band: score >= s.optimal ? 'Optimal' : score >= s.watch ? 'Watch' : 'Critical',
      openUnits: base,
    };
  }

  // ── settings (W3 admin) ──

  async settings(scope = 'GLOBAL') {
    return this.deps.fulfilmentSettings.all(scope);
  }

  async putSettings(
    caller: Caller,
    scope: string,
    values: Partial<Record<FulfilmentSettingKey, unknown>>,
  ) {
    const bad = Object.keys(values).filter(
      (k) => !FULFILMENT_KEYS.includes(k as FulfilmentSettingKey),
    );
    if (bad.length > 0)
      throw new ValidationError(
        bad.map((k) => ({ path: `body.${k}`, message: 'unknown setting' })),
      );
    const wrong = Object.entries(values).flatMap(([k, v]) => {
      const message = settingProblem(k as FulfilmentSettingKey, v, scope);
      return message === null ? [] : [{ path: `body.${k}`, message }];
    });
    if (wrong.length > 0) throw new ValidationError(wrong);
    if (scope !== 'GLOBAL') caller.access.require('warehouse.configure', scope);
    await this.deps.runInTransaction(async (tx) => {
      for (const [k, v] of Object.entries(values))
        await this.deps.fulfilmentSettings.set(
          tx,
          k as FulfilmentSettingKey,
          v,
          caller.userId,
          scope,
        );
      await this.deps.auditService.record(
        tx,
        { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
        {
          action: 'fulfilment.settings_changed',
          targetType: 'fulfilment_settings',
          targetId: scope,
          after: values,
        },
      );
    });
    return this.deps.fulfilmentSettings.all(scope);
  }

  /** Restricted SKU quantities of a customer since a date (compliance ledger). */
  async customerPeriodQty(userId: string, variantIds: readonly string[], since: Date) {
    return await this.read.customerPeriodQty(userId, variantIds, since);
  }

  defaults() {
    return FULFILMENT_SETTINGS;
  }

  /**
   * D-60 unit trace (quality-service QR scan): the shipment a unit left in, its order and buyer
   * (user id only) and the delivery proof flags. Vehicle number is Future (null).
   */
  async shipmentTrace(shipmentId: string) {
    const { fulfilmentRepository: repo, warehousesService } = this.deps;
    const s = await repo.shipment(shipmentId);
    if (s === null) return null;
    const [order, pod, warehouses] = await Promise.all([
      repo.order(s.orderId),
      repo.pod(shipmentId),
      warehousesService.findMany([s.warehouseId]),
    ]);
    if (order?.userId == null) return null;
    return {
      shipmentId: s.id,
      shipmentNo: s.shipmentNo,
      orderId: s.orderId,
      orderNo: order.orderNo,
      customerUserId: order.userId,
      warehouseId: s.warehouseId,
      warehouseName: warehouses[0]?.name ?? '',
      dispatchedAt: s.dispatchedAt?.toISOString() ?? null,
      vehicleNo: null,
      deliveredAt: (pod?.deliveredAt ?? s.deliveredAt)?.toISOString() ?? null,
      otpVerified: pod?.otpVerifiedAt != null,
      hasPhotoProof: (pod?.mediaKeys.length ?? 0) > 0,
    };
  }
}
