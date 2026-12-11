import { type MetricValue, kpiMetric, metric, pct } from '@farmx/common/metrics';
import { type StatsRange, istRange, istToday, previousRange } from '@farmx/common/stats';
import { warehouseKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import type {
  CostedShipment,
  NodeCount,
  OrderFactsGroup,
} from './fulfilment.metrics.repository.js';
import { addDays, istStart } from './fulfilment.rules.js';

const LIVE_TTL_S = 60;
const PAST_TTL_S = 3600;
/** Late changes (a cancelled follow-up, a POD entered later) are picked up for this many days. */
export const REBUILD_DAYS = 35;

const hours = (min: number | null) => (min === null ? null : Math.round(min / 6) / 10);
const rupees = (paise: number) => Math.round(paise) / 100;

const EMPTY: OrderFactsGroup = {
  day: null,
  nodeId: null,
  orders: 0,
  promised: 0,
  onTime: 0,
  otif: 0,
  inFull: 0,
  firstFill: 0,
  perfect: 0,
  split: 0,
  cycleP50Min: null,
  cycleP90Min: null,
};
const totalOf = (g: readonly OrderFactsGroup[]) =>
  g.find((x) => x.day === null && x.nodeId === null) ?? EMPTY;
const sumOf = (rows: readonly NodeCount[]) =>
  rows.reduce((a, r) => ({ total: a.total + r.total, hits: a.hits + r.hits }), {
    total: 0,
    hits: 0,
  });

/** A percent metric from counts, against the previous period's counts. */
const rate = (key: string, n: number, d: number, pn: number, pd: number): MetricValue => ({
  ...metric(key, 'PCT', pct(n, d), pct(pn, pd)),
  numerator: n,
  denominator: d,
});

export interface FulfilmentInput {
  cur: OrderFactsGroup[];
  prev: OrderFactsGroup[];
  pod: NodeCount[];
  prevPod: NodeCount[];
  attempts: NodeCount[];
  prevAttempts: NodeCount[];
  cancels: { total: number; hits: number };
  prevCancels: { total: number; hits: number };
}

export interface FulfilmentReport {
  from: string;
  to: string;
  previous: StatsRange;
  /** k6, otif, fillRate, perfectOrder, cycleP50Hours, cycleP90Hours, splitOrders, cancelBeforePick, deliveryFailure, podCoverage, ordersCompleted. */
  metrics: MetricValue[];
  byDay: { date: string; orders: number; onTimePct: number | null; otifPct: number | null }[];
  byNode: {
    warehouseId: string;
    orders: number;
    onTimePct: number | null;
    otifPct: number | null;
    fillPct: number | null;
    perfectPct: number | null;
    splitPct: number | null;
    cycleP50Hours: number | null;
    cycleP90Hours: number | null;
    podPct: number | null;
    failedPct: number | null;
  }[];
  asOf: string;
}

/** #36–#43 from the per-order facts (orders) and the per-consignment / per-attempt counts. */
export const toFulfilment = (
  range: StatsRange,
  x: FulfilmentInput,
  asOf: string,
): FulfilmentReport => {
  const t = totalOf(x.cur);
  const p = totalOf(x.prev);
  const pod = sumOf(x.pod);
  const prevPod = sumOf(x.prevPod);
  const att = sumOf(x.attempts);
  const prevAtt = sumOf(x.prevAttempts);
  const days: string[] = [];
  for (let d = range.from; d <= range.to; d = addDays(d, 1)) days.push(d);
  const byDay = new Map(x.cur.filter((g) => g.day !== null).map((g) => [g.day, g]));
  const byNode = new Map(x.cur.filter((g) => g.nodeId !== null).map((g) => [g.nodeId, g]));
  const podAt = new Map(x.pod.map((r) => [r.warehouseId, r]));
  const attAt = new Map(x.attempts.map((r) => [r.warehouseId, r]));
  const nodes = [...new Set([...byNode.keys(), ...podAt.keys(), ...attAt.keys()])].filter(
    (n): n is string => n !== null,
  );
  return {
    from: range.from,
    to: range.to,
    previous: previousRange(range),
    metrics: [
      { ...kpiMetric('k6', 'K6', t.onTime, t.promised), previous: pct(p.onTime, p.promised) },
      rate('otif', t.otif, t.promised, p.otif, p.promised),
      rate('fillRate', t.firstFill, t.orders, p.firstFill, p.orders),
      rate('perfectOrder', t.perfect, t.promised, p.perfect, p.promised),
      metric('cycleP50Hours', 'HOURS', hours(t.cycleP50Min), hours(p.cycleP50Min)),
      metric('cycleP90Hours', 'HOURS', hours(t.cycleP90Min), hours(p.cycleP90Min)),
      rate('splitOrders', t.split, t.orders, p.split, p.orders),
      rate(
        'cancelBeforePick',
        x.cancels.hits,
        x.cancels.total,
        x.prevCancels.hits,
        x.prevCancels.total,
      ),
      rate('deliveryFailure', att.hits, att.total, prevAtt.hits, prevAtt.total),
      rate('podCoverage', pod.hits, pod.total, prevPod.hits, prevPod.total),
      metric('ordersCompleted', 'COUNT', t.orders, p.orders),
    ],
    byDay: days.map((date) => {
      const g = byDay.get(date) ?? EMPTY;
      return {
        date,
        orders: g.orders,
        onTimePct: pct(g.onTime, g.promised),
        otifPct: pct(g.otif, g.promised),
      };
    }),
    byNode: nodes.sort().map((warehouseId) => {
      const g = byNode.get(warehouseId) ?? EMPTY;
      const pd = podAt.get(warehouseId);
      const at = attAt.get(warehouseId);
      return {
        warehouseId,
        orders: g.orders,
        onTimePct: pct(g.onTime, g.promised),
        otifPct: pct(g.otif, g.promised),
        fillPct: pct(g.firstFill, g.orders),
        perfectPct: pct(g.perfect, g.promised),
        splitPct: pct(g.split, g.orders),
        cycleP50Hours: hours(g.cycleP50Min),
        cycleP90Hours: hours(g.cycleP90Min),
        podPct: pd === undefined ? null : pct(pd.hits, pd.total),
        failedPct: at === undefined ? null : pct(at.hits, at.total),
      };
    }),
    asOf,
  };
};

export type WeightBand = 'UP_TO_25_KG' | '25_TO_100_KG' | '100_TO_500_KG' | 'OVER_500_KG';
export const weightBand = (kg: number): WeightBand =>
  kg <= 25
    ? 'UP_TO_25_KG'
    : kg <= 100
      ? '25_TO_100_KG'
      : kg <= 500
        ? '100_TO_500_KG'
        : 'OVER_500_KG';

interface CostCell {
  orders: number;
  tripCost: number;
}
export interface DeliveryCostMetrics {
  from: string;
  to: string;
  total: CostCell;
  /** Running cost of the node's trips (₹) and its completed orders (#36 facts). */
  byNode: ({ warehouseId: string } & CostCell)[];
  /** Trip cost split equally over the trip's shipments; orders = distinct orders on costed shipments. */
  byPack: ({ packType: string } & CostCell)[];
  byWeight: ({ band: WeightBand } & CostCell)[];
  asOf: string;
}

/** #44 (warehouse part): trip running costs per node, package type and weight band. */
export const toDeliveryCost = (
  range: StatsRange,
  nodeOrders: readonly { nodeId: string | null; orders: number }[],
  trips: readonly { tripId: string; warehouseId: string; paise: number; shipmentIds: string[] }[],
  shipments: readonly CostedShipment[],
  asOf: string,
): DeliveryCostMetrics => {
  const node = new Map<string, CostCell>();
  const cell = (m: Map<string, CostCell>, k: string) => {
    const c = m.get(k) ?? { orders: 0, tripCost: 0 };
    m.set(k, c);
    return c;
  };
  for (const r of nodeOrders) if (r.nodeId !== null) cell(node, r.nodeId).orders += r.orders;
  const share = new Map<string, number>();
  for (const t of trips) {
    cell(node, t.warehouseId).tripCost += t.paise;
    for (const id of t.shipmentIds)
      share.set(id, (share.get(id) ?? 0) + t.paise / t.shipmentIds.length);
  }
  const split = (key: (s: CostedShipment) => string) => {
    const cost = new Map<string, number>();
    const orders = new Map<string, Set<string>>();
    for (const s of shipments) {
      const k = key(s);
      cost.set(k, (cost.get(k) ?? 0) + (share.get(s.shipmentId) ?? 0));
      orders.set(k, (orders.get(k) ?? new Set()).add(s.orderId));
    }
    return [...cost.keys()].sort().map((k) => ({
      k,
      orders: orders.get(k)?.size ?? 0,
      tripCost: rupees(cost.get(k) ?? 0),
    }));
  };
  const byNode = [...node.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([warehouseId, c]) => ({ warehouseId, orders: c.orders, tripCost: rupees(c.tripCost) }));
  return {
    from: range.from,
    to: range.to,
    total: {
      orders: byNode.reduce((a, r) => a + r.orders, 0),
      tripCost: rupees(trips.reduce((a, t) => a + t.paise, 0)),
    },
    byNode,
    byPack: split((s) => s.packType ?? 'NONE').map(({ k, ...c }) => ({ packType: k, ...c })),
    byWeight: split((s) => weightBand(s.weightKg)).map(({ k, ...c }) => ({
      band: k as WeightBand,
      ...c,
    })),
    asOf,
  };
};

export interface NodeHealth {
  from: string;
  to: string;
  /** nodesActive (ACTIVE ÷ all), limitedDays (Σ over nodes), weatherHolds (open). */
  metrics: MetricValue[];
  nodes: {
    warehouseId: string;
    code: string;
    name: string;
    status: string;
    reason: string | null;
    since: string | null;
    limitedDays: number;
    weatherHolds: number;
  }[];
  asOf: string;
}

export interface CoaReport {
  from: string;
  to: string;
  /** k3: consignments whose every COA-needing batch was VALID at delivery ÷ those with one. */
  metrics: MetricValue[];
  byNode: { warehouseId: string; consignments: number; complete: number; pct: number | null }[];
  asOf: string;
}

/** #59 K3 per delivered consignment (`coaComplete` snapshot taken at delivery). */
export const toCoa = (
  range: StatsRange,
  cur: readonly NodeCount[],
  prev: readonly NodeCount[],
  asOf: string,
): CoaReport => {
  const t = sumOf(cur);
  const p = sumOf(prev);
  return {
    from: range.from,
    to: range.to,
    metrics: [{ ...kpiMetric('k3', 'K3', t.hits, t.total), previous: pct(p.hits, p.total) }],
    byNode: cur.map((r) => ({
      warehouseId: r.warehouseId,
      consignments: r.total,
      complete: r.hits,
      pct: pct(r.hits, r.total),
    })),
    asOf,
  };
};

/**
 * D-76 fulfilment metrics (farmX-matrix #36–#45): per-order facts from the nightly rows + today
 * live, trip costs from dispatch, node status from warehouses. Cached 60 s (today) / 1 h.
 */
export class FulfilmentMetrics {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'fulfilmentMetricsRepository'
      | 'dispatchService'
      | 'warehousesService'
      | 'runInTransaction'
      | 'cache'
    >,
  ) {}

  private groups(range: StatsRange) {
    const today = istToday();
    return this.deps.fulfilmentMetricsRepository.groups(
      range.from,
      range.to,
      today,
      istStart(today),
      new Date(),
    );
  }

  fulfilment(range: StatsRange): Promise<FulfilmentReport> {
    return this.cached(['fulfilment', range.from, range.to], range.to, async () => {
      const r = this.deps.fulfilmentMetricsRepository;
      const before = previousRange(range);
      const now = istRange(range);
      const was = istRange(before);
      const [cur, prev, pod, prevPod, attempts, prevAttempts, cancels, prevCancels] =
        await Promise.all([
          this.groups(range),
          this.groups(before),
          r.podCoverage(now.gte, now.lt),
          r.podCoverage(was.gte, was.lt),
          r.attempts(now.gte, now.lt),
          r.attempts(was.gte, was.lt),
          r.cancellations(now.gte, now.lt),
          r.cancellations(was.gte, was.lt),
        ]);
      return toFulfilment(
        range,
        { cur, prev, pod, prevPod, attempts, prevAttempts, cancels, prevCancels },
        new Date().toISOString(),
      );
    });
  }

  deliveryCost(range: StatsRange): Promise<DeliveryCostMetrics> {
    return this.cached(['delivery-cost', range.from, range.to], range.to, async () => {
      const [groups, trips] = await Promise.all([
        this.groups(range),
        this.deps.dispatchService.costsByTrip(istRange(range)),
      ]);
      const shipments = await this.deps.fulfilmentMetricsRepository.costedShipments(
        trips.flatMap((t) => t.shipmentIds),
      );
      return toDeliveryCost(
        range,
        groups.filter((g) => g.day === null && g.nodeId !== null),
        trips,
        shipments,
        new Date().toISOString(),
      );
    });
  }

  nodes(range: StatsRange): Promise<NodeHealth> {
    return this.cached(['nodes', range.from, range.to], range.to, async () => {
      const [rows, holds] = await Promise.all([
        this.deps.warehousesService.health(istRange(range)),
        this.deps.fulfilmentMetricsRepository.weatherHolds(),
      ]);
      const held = new Map(holds.map((h) => [h.warehouseId, h.holds]));
      const nodes = rows.map((n) => ({
        ...n,
        since: n.since === null ? null : n.since.toISOString(),
        weatherHolds: held.get(n.warehouseId) ?? 0,
      }));
      const active = nodes.filter((n) => n.status === 'ACTIVE').length;
      return {
        from: range.from,
        to: range.to,
        metrics: [
          {
            ...metric('nodesActive', 'COUNT', active),
            numerator: active,
            denominator: nodes.length,
          },
          metric(
            'limitedDays',
            'DAYS',
            Math.round(nodes.reduce((a, n) => a + n.limitedDays, 0) * 10) / 10,
          ),
          metric(
            'weatherHolds',
            'COUNT',
            nodes.reduce((a, n) => a + n.weatherHolds, 0),
          ),
        ],
        nodes,
        asOf: new Date().toISOString(),
      };
    });
  }

  coa(range: StatsRange): Promise<CoaReport> {
    return this.cached(['coa', range.from, range.to], range.to, async () => {
      const r = this.deps.fulfilmentMetricsRepository;
      const now = istRange(range);
      const was = istRange(previousRange(range));
      const [cur, prev] = await Promise.all([r.coa(now.gte, now.lt), r.coa(was.gte, was.lt)]);
      return toCoa(range, cur, prev, new Date().toISOString());
    });
  }

  /** Vendor facts input (stock nightly job): issued units + GMV per batch × IST month. */
  issuedByBatch(fromMonth: string) {
    return this.deps.fulfilmentMetricsRepository.issuedByBatch(fromMonth);
  }

  /** Nightly (daily-rollup job): rebuild the completed-order rows of the last 35 IST days. */
  async rollup(): Promise<{ from: string; orders: number }> {
    const today = istToday();
    const from = addDays(today, -REBUILD_DAYS);
    const orders = await this.deps.runInTransaction((tx) =>
      this.deps.fulfilmentMetricsRepository.rebuild(tx, from, today),
    );
    return { from, orders };
  }

  private cached<T>(parts: string[], lastDay: string, load: () => Promise<T>): Promise<T> {
    const ttl = lastDay >= istToday() ? LIVE_TTL_S : PAST_TTL_S;
    return this.deps.cache.getOrSet(warehouseKeys.metrics(...parts), ttl, load);
  }
}
