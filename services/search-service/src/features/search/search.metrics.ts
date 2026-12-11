import { type MetricValue, metric, pct, unavailable } from '@farmx/common/metrics';
import { type StatsRange, istRange, previousRange } from '@farmx/common/stats';
import { searchKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

/** PDF refresh: daily. */
const TTL_S = 3600;

export interface LiquidityCounts {
  searches: number;
  filled: number;
  zeroResults: number;
  zero: { query: string; n: number }[];
}

export interface SearchLiquidityMetrics {
  from: string;
  to: string;
  previous: StatsRange;
  /** searchToFill, zeroResults (PCT), customerSearches (COUNT), zeroInStock (not available). */
  metrics: MetricValue[];
  /** Top 20 zero-result customer queries (masked). */
  zeroTerms: { query: string; searches: number }[];
  asOf: string;
}

/** #10 search-to-fill and #11 zero results, customers only. */
export const toSearchLiquidity = (
  range: StatsRange,
  cur: LiquidityCounts,
  prev: LiquidityCounts,
  asOf: string,
): SearchLiquidityMetrics => ({
  from: range.from,
  to: range.to,
  previous: previousRange(range),
  metrics: [
    {
      ...metric(
        'searchToFill',
        'PCT',
        pct(cur.filled, cur.searches),
        pct(prev.filled, prev.searches),
      ),
      numerator: cur.filled,
      denominator: cur.searches,
    },
    {
      ...metric(
        'zeroResults',
        'PCT',
        pct(cur.zeroResults, cur.searches),
        pct(prev.zeroResults, prev.searches),
      ),
      numerator: cur.zeroResults,
      denominator: cur.searches,
    },
    metric('customerSearches', 'COUNT', cur.searches, prev.searches),
    unavailable('zeroInStock', 'PCT', 'stock in the product search index'),
  ],
  zeroTerms: cur.zero.map((z) => ({ query: z.query, searches: z.n })),
  asOf,
});

/** D-76 search metrics. Aggregates only; cached 1 h. */
export class SearchMetrics {
  constructor(private readonly deps: Pick<Cradle, 'searchRepository' | 'cache'>) {}

  liquidity(range: StatsRange): Promise<SearchLiquidityMetrics> {
    const key = searchKeys.metrics('liquidity', range.from, range.to);
    return this.deps.cache.getOrSet(key, TTL_S, async () => {
      const cur = istRange(range);
      const prev = istRange(previousRange(range));
      const [c, p] = await Promise.all([
        this.deps.searchRepository.liquidity(cur.gte, cur.lt),
        this.deps.searchRepository.liquidity(prev.gte, prev.lt),
      ]);
      return toSearchLiquidity(range, c, p, new Date().toISOString());
    });
  }
}
