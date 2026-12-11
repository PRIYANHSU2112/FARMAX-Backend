import { type MetricValue, metric, pct } from '@farmx/common/metrics';
import { type StatsRange, istRange, previousRange } from '@farmx/common/stats';
import { inventoryKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import type { MatchRow } from './reservations.types.js';

/** PDF refresh: hourly. */
const TTL_S = 3600;

export interface MatchingMetrics {
  from: string;
  to: string;
  previous: StatsRange;
  /** matchRate (PCT), reservedLines (COUNT). */
  metrics: MetricValue[];
  byNode: { warehouseId: string; lines: number; matched: number; pct: number | null }[];
  asOf: string;
}

const total = (rows: readonly MatchRow[]) => ({
  lines: rows.reduce((a, r) => a + r.lines, 0),
  matched: rows.reduce((a, r) => a + r.matched, 0),
});

/** #12: reserved cart lines one node (the cart's primary node) fills whole ÷ reserved cart lines. */
export const toMatching = (
  range: StatsRange,
  cur: readonly MatchRow[],
  prev: readonly MatchRow[],
  asOf: string,
): MatchingMetrics => {
  const c = total(cur);
  const p = total(prev);
  return {
    from: range.from,
    to: range.to,
    previous: previousRange(range),
    metrics: [
      {
        ...metric('matchRate', 'PCT', pct(c.matched, c.lines), pct(p.matched, p.lines)),
        numerator: c.matched,
        denominator: c.lines,
      },
      metric('reservedLines', 'COUNT', c.lines, p.lines),
    ],
    byNode: [...cur]
      .sort((a, b) => a.warehouseId.localeCompare(b.warehouseId))
      .map((r) => ({ ...r, pct: pct(r.matched, r.lines) })),
    asOf,
  };
};

/** D-76 inventory metrics. Aggregates only; cached 1 h. */
export class ReservationMetrics {
  constructor(private readonly deps: Pick<Cradle, 'reservationsRepository' | 'cache'>) {}

  matching(range: StatsRange): Promise<MatchingMetrics> {
    const key = inventoryKeys.metrics('matching', range.from, range.to);
    return this.deps.cache.getOrSet(key, TTL_S, async () => {
      const cur = istRange(range);
      const prev = istRange(previousRange(range));
      const [c, p] = await Promise.all([
        this.deps.reservationsRepository.matching(cur.gte, cur.lt),
        this.deps.reservationsRepository.matching(prev.gte, prev.lt),
      ]);
      return toMatching(range, c, p, new Date().toISOString());
    });
  }
}
