import { type MetricValue, metric, pct } from '@farmx/common/metrics';
import { type StatsRange, istRange, istToday, previousRange } from '@farmx/common/stats';
import { logisticsKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

const LIVE_TTL_S = 60;
const PAST_TTL_S = 3600;

export interface VisitCold {
  warehouseId: string;
  readings: number;
  excursions: number;
  incomplete: number;
}

interface ColdCounts {
  /** Delivered stops with at least one handover reading. */
  cold: number;
  /** …whose readings were all COMPLIANT. */
  inRange: number;
  excursions: number;
  incomplete: number;
}

const countsOf = (rows: readonly VisitCold[]): ColdCounts =>
  rows.reduce(
    (a, r) => ({
      cold: a.cold + 1,
      inRange: a.inRange + (r.excursions === 0 && r.incomplete === 0 ? 1 : 0),
      excursions: a.excursions + r.excursions,
      incomplete: a.incomplete + (r.incomplete > 0 ? 1 : 0),
    }),
    { cold: 0, inRange: 0, excursions: 0, incomplete: 0 },
  );
const perShipment = (c: ColdCounts) =>
  c.cold === 0 ? null : Math.round((c.excursions * 100) / c.cold) / 100;

export interface ColdChainMetrics {
  from: string;
  to: string;
  previous: StatsRange;
  /** inRange (% of cold deliveries all COMPLIANT), excursionsPerShipment, coldDeliveries, dataIncomplete. */
  metrics: MetricValue[];
  byNode: {
    warehouseId: string;
    coldDeliveries: number;
    inRangePct: number | null;
    excursionsPerShipment: number | null;
  }[];
  asOf: string;
}

/** #63 from the handover readings of delivered stops (only stops with a cold box have readings). */
export const toColdChain = (
  range: StatsRange,
  cur: readonly VisitCold[],
  prev: readonly VisitCold[],
  asOf: string,
): ColdChainMetrics => {
  const c = countsOf(cur);
  const p = countsOf(prev);
  const nodes = new Map<string, VisitCold[]>();
  for (const v of cur) nodes.set(v.warehouseId, [...(nodes.get(v.warehouseId) ?? []), v]);
  return {
    from: range.from,
    to: range.to,
    previous: previousRange(range),
    metrics: [
      {
        ...metric('inRange', 'PCT', pct(c.inRange, c.cold), pct(p.inRange, p.cold)),
        numerator: c.inRange,
        denominator: c.cold,
      },
      metric('excursionsPerShipment', 'COUNT', perShipment(c), perShipment(p)),
      metric('coldDeliveries', 'COUNT', c.cold, p.cold),
      metric('dataIncomplete', 'COUNT', c.incomplete, p.incomplete),
    ],
    byNode: [...nodes.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([warehouseId, rows]) => {
        const n = countsOf(rows);
        return {
          warehouseId,
          coldDeliveries: n.cold,
          inRangePct: pct(n.inRange, n.cold),
          excursionsPerShipment: perShipment(n),
        };
      }),
    asOf,
  };
};

export interface DriverPayMetrics {
  from: string;
  to: string;
  /** Rupees per node (warehouseId null = statements without a node). */
  byNode: { warehouseId: string | null; driverPay: number; statements: number }[];
  total: number;
  asOf: string;
}

/**
 * D-76 logistics metrics: cold chain (#63) and driver pay for delivery cost (#44). Aggregates only;
 * cached 60 s (today) / 1 h.
 */
export class MetricsService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'visitsService' | 'readingsService' | 'statementsService' | 'cache'
    >,
  ) {}

  private async cold(range: StatsRange): Promise<VisitCold[]> {
    const visits = await this.deps.visitsService.deliveredIn(istRange(range));
    const stats = await this.deps.readingsService.visitStats(visits.map((v) => v.id));
    const node = new Map(visits.map((v) => [v.id, v.warehouseId]));
    return stats.flatMap((s) => {
      const warehouseId = node.get(s.visitId);
      return warehouseId === undefined || s.readings === 0 ? [] : [{ warehouseId, ...s }];
    });
  }

  coldChain(range: StatsRange): Promise<ColdChainMetrics> {
    return this.cached(['cold-chain', range.from, range.to], range.to, async () => {
      const [cur, prev] = await Promise.all([this.cold(range), this.cold(previousRange(range))]);
      return toColdChain(range, cur, prev, new Date().toISOString());
    });
  }

  deliveryCost(range: StatsRange): Promise<DriverPayMetrics> {
    return this.cached(['delivery-cost', range.from, range.to], range.to, async () => {
      const rows = await this.deps.statementsService.payByNode(range);
      const byNode = rows
        .map((r) => ({
          warehouseId: r.warehouseId,
          driverPay: Math.round(r.paise) / 100,
          statements: r.statements,
        }))
        .sort((a, b) => (a.warehouseId ?? '').localeCompare(b.warehouseId ?? ''));
      return {
        from: range.from,
        to: range.to,
        byNode,
        total: Math.round(rows.reduce((a, r) => a + r.paise, 0)) / 100,
        asOf: new Date().toISOString(),
      };
    });
  }

  private cached<T>(parts: string[], lastDay: string, load: () => Promise<T>): Promise<T> {
    const ttl = lastDay >= istToday() ? LIVE_TTL_S : PAST_TTL_S;
    return this.deps.cache.getOrSet(logisticsKeys.metrics(...parts), ttl, load);
  }
}
