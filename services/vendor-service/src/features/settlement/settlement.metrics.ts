import { type MetricValue, kpiMetric, metric } from '@farmx/common/metrics';
import { type StatsRange, istRange, previousRange } from '@farmx/common/stats';
import type { Cradle } from '@fastify/awilix';

export interface SettlementMetricsReport {
  from: string;
  to: string;
  metrics: MetricValue[];
  asOf: string;
}

const rupees = (paise: bigint | number) => Math.round(Number(paise)) / 100;

/**
 * D-76 finance metrics owned by settlement: #47 K2 same-day payout, #48 settlement lag, #21
 * exposure (now); #51 reversals is its own route (Super Admin key).
 */
export class SettlementMetrics {
  constructor(private readonly deps: Pick<Cradle, 'settlementRepository' | 'settlementPayees'>) {}

  async payouts(range: StatsRange): Promise<SettlementMetricsReport> {
    const repo = this.deps.settlementRepository;
    const cur = istRange(range);
    const prevRange = previousRange(range);
    const was = istRange(prevRange);
    const [same, lag, lagPrev, k] = await Promise.all([
      repo.sameDay(range.from, range.to),
      repo.lag(cur.gte, cur.lt),
      repo.lag(was.gte, was.lt),
      this.deps.settlementPayees.kpis(),
    ]);
    return {
      from: range.from,
      to: range.to,
      metrics: [
        kpiMetric('k2', 'K2', same.sameDay, same.paid),
        metric('settlementLagHours', 'HOURS', lag.hours, lagPrev.hours),
        metric('exposurePct', 'PCT', k.exposureCeilingPaise === 0 ? null : Math.round((k.exposurePaise * 1000) / k.exposureCeilingPaise) / 10),
        metric('exposureValue', 'INR', rupees(k.exposurePaise)),
      ],
      asOf: new Date().toISOString(),
    };
  }

  async reversals(range: StatsRange): Promise<SettlementMetricsReport> {
    const repo = this.deps.settlementRepository;
    const cur = istRange(range);
    const was = istRange(previousRange(range));
    const [now, prev] = await Promise.all([repo.reversalTotals(cur.gte, cur.lt), repo.reversalTotals(was.gte, was.lt)]);
    return {
      from: range.from,
      to: range.to,
      metrics: [metric('reversals', 'COUNT', now.count, prev.count), metric('reversalsValue', 'INR', rupees(now.amountPaise), rupees(prev.amountPaise))],
      asOf: new Date().toISOString(),
    };
  }
}
