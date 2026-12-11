import { ConflictError } from '@farmx/common/errors';
import { type MetricValue, metric, pct } from '@farmx/common/metrics';
import { type StatsRange, istRange, istToday, previousRange } from '@farmx/common/stats';
import { productKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import type { Actor } from '../audit/index.js';
import type { CatalogueCounts, Targets, VerificationStats } from './products.metrics.repository.js';

const LIVE_TTL_S = 60;
const PAST_TTL_S = 3600;

export interface TargetsView {
  skuTarget: number | null;
  brandTarget: number | null;
  version: number;
  updatedAt: string;
}

export interface CatalogueMetrics {
  from: string;
  to: string;
  previous: StatsRange;
  /**
   * activeSkus, activeBrands (COUNT, previous = those already listed before `from`, target),
   * skuTargetPct, brandTargetPct (PCT of the target), verificationP50 / P90 (HOURS), approvals.
   */
  metrics: MetricValue[];
  targets: TargetsView;
  asOf: string;
}

const hours = (h: number | null) => (h === null ? null : Math.round(h * 10) / 10);
const withTarget = (m: MetricValue, target: number | null): MetricValue =>
  target === null ? m : { ...m, target };

const viewOf = (t: Targets): TargetsView => ({
  skuTarget: t.skuTarget,
  brandTarget: t.brandTarget,
  version: t.version,
  updatedAt: t.updatedAt.toISOString(),
});

/** #16 counts against the onboarding target; #22 submit → approve hours. */
export const toCatalogue = (
  range: StatsRange,
  c: CatalogueCounts,
  cur: VerificationStats,
  prev: VerificationStats,
  targets: Targets,
  asOf: string,
): CatalogueMetrics => ({
  from: range.from,
  to: range.to,
  previous: previousRange(range),
  metrics: [
    withTarget(metric('activeSkus', 'COUNT', c.skus, c.skusBefore), targets.skuTarget),
    withTarget(metric('activeBrands', 'COUNT', c.brands, c.brandsBefore), targets.brandTarget),
    metric(
      'skuTargetPct',
      'PCT',
      targets.skuTarget === null ? null : pct(c.skus, targets.skuTarget),
    ),
    metric(
      'brandTargetPct',
      'PCT',
      targets.brandTarget === null ? null : pct(c.brands, targets.brandTarget),
    ),
    metric('verificationP50', 'HOURS', hours(cur.p50), hours(prev.p50)),
    metric('verificationP90', 'HOURS', hours(cur.p90), hours(prev.p90)),
    metric('approvals', 'COUNT', cur.approvals, prev.approvals),
  ],
  targets: viewOf(targets),
  asOf,
});

/** D-76 catalogue metrics and their targets. Aggregates only; cached 60 s (today) / 1 h. */
export class ProductMetrics {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'productsMetricsRepository' | 'auditService' | 'runInTransaction' | 'cache'
    >,
  ) {}

  async catalogue(range: StatsRange): Promise<CatalogueMetrics> {
    const repo = this.deps.productsMetricsRepository;
    const targets = await repo.targets();
    const ttl = range.to >= istToday() ? LIVE_TTL_S : PAST_TTL_S;
    // The targets version is in the key, so a new target shows at once.
    const key = productKeys.metrics('catalogue', range.from, range.to, String(targets.version));
    return this.deps.cache.getOrSet(key, ttl, async () => {
      const cur = istRange(range);
      const prev = istRange(previousRange(range));
      const [counts, v, p] = await Promise.all([
        repo.catalogue(cur.gte),
        repo.verification(cur.gte, cur.lt),
        repo.verification(prev.gte, prev.lt),
      ]);
      return toCatalogue(range, counts, v, p, targets, new Date().toISOString());
    });
  }

  async targets(): Promise<TargetsView> {
    return viewOf(await this.deps.productsMetricsRepository.targets());
  }

  /** Versioned (If-Match), audited; null clears a target. */
  async setTargets(
    input: { skuTarget: number | null; brandTarget: number | null; reason: string },
    ifMatch: number | undefined,
    actor: Actor,
  ): Promise<TargetsView> {
    const repo = this.deps.productsMetricsRepository;
    const saved = await this.deps.runInTransaction(async (tx) => {
      const current = await repo.lockTargets(tx);
      if (ifMatch !== undefined && ifMatch !== current.version)
        throw new ConflictError('The targets were changed by someone else; reload and retry', {
          details: { reason: 'VERSION_CONFLICT', currentVersion: current.version },
        });
      const { reason, ...data } = input;
      const next = await repo.saveTargets(tx, data, actor.userId);
      await this.deps.auditService.record(tx, actor, {
        action: 'product.metrics_targets',
        targetType: 'product_settings',
        targetId: '1',
        before: { skuTarget: current.skuTarget, brandTarget: current.brandTarget },
        after: data,
        reason,
      });
      return next;
    });
    return viewOf(saved);
  }
}
