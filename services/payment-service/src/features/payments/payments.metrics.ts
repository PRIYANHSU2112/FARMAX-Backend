import { type MetricValue, metric, pct } from '@farmx/common/metrics';
import { type StatsRange, istRange, istToday, previousRange } from '@farmx/common/stats';
import { paymentKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import type { RailRow } from './payments.types.js';

const LIVE_TTL_S = 60;
const PAST_TTL_S = 3600;

export interface RailMetrics {
  from: string;
  to: string;
  previous: StatsRange;
  /** paymentSuccess, upiSuccess, cardSuccess, netbankingSuccess (PCT), upiLimitFailures (COUNT). */
  metrics: MetricValue[];
  byRail: { method: string; attempts: number; ok: number; failed: number; pct: number | null }[];
  asOf: string;
}

const sum = (rows: readonly RailRow[], method?: string) => {
  const of = method === undefined ? rows : rows.filter((r) => r.method === method);
  return {
    ok: of.reduce((a, r) => a + r.ok, 0),
    ended: of.reduce((a, r) => a + r.ok + r.failed, 0),
    limit: of.reduce((a, r) => a + r.limitFailures, 0),
  };
};

const success = (key: string, cur: readonly RailRow[], prev: readonly RailRow[], m?: string) => {
  const c = sum(cur, m);
  const p = sum(prev, m);
  return {
    ...metric(key, 'PCT', pct(c.ok, c.ended), pct(p.ok, p.ended)),
    numerator: c.ok,
    denominator: c.ended,
  };
};

/** #49: share of ended gateway attempts that were captured, overall and per rail. */
export const toRails = (
  range: StatsRange,
  cur: readonly RailRow[],
  prev: readonly RailRow[],
  asOf: string,
): RailMetrics => ({
  from: range.from,
  to: range.to,
  previous: previousRange(range),
  metrics: [
    success('paymentSuccess', cur, prev),
    success('upiSuccess', cur, prev, 'upi'),
    success('cardSuccess', cur, prev, 'card'),
    success('netbankingSuccess', cur, prev, 'netbanking'),
    metric('upiLimitFailures', 'COUNT', sum(cur, 'upi').limit, sum(prev, 'upi').limit),
  ],
  byRail: [...cur]
    .sort((a, b) => b.ok + b.failed - (a.ok + a.failed) || a.method.localeCompare(b.method))
    .map((r) => ({
      method: r.method,
      attempts: r.ok + r.failed,
      ok: r.ok,
      failed: r.failed,
      pct: pct(r.ok, r.ok + r.failed),
    })),
  asOf,
});

/** D-76 payment metrics. Aggregates only; cached 60 s (range ending today) / 1 h. */
export class PaymentMetrics {
  constructor(private readonly deps: Pick<Cradle, 'paymentsRepository' | 'cache'>) {}

  rails(range: StatsRange): Promise<RailMetrics> {
    const ttl = range.to >= istToday() ? LIVE_TTL_S : PAST_TTL_S;
    return this.deps.cache.getOrSet(
      paymentKeys.metrics('rails', range.from, range.to),
      ttl,
      async () => {
        const cur = istRange(range);
        const prev = istRange(previousRange(range));
        const [c, p] = await Promise.all([
          this.deps.paymentsRepository.rails(cur.gte, cur.lt),
          this.deps.paymentsRepository.rails(prev.gte, prev.lt),
        ]);
        return toRails(range, c, p, new Date().toISOString());
      },
    );
  }
}
