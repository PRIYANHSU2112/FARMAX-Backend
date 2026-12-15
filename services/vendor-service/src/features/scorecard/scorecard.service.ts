import { toPage } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { istDay } from '../../adapters/clock.js';
import type { Caller, VendorCaller } from '../../middleware/guards.js';
import { actorOf } from '../../shared/helpers.js';

import { type Measure, type WarehouseScore, actionsOf, gradeOf, measuresOf, monthLabel, monthWindow, previousMonth } from './scorecard.rules.js';

/**
 * D-79 P4 monthly scorecard (#108). The rollup (1st of the month, 06:30 IST, previous month; or a
 * staff re-run) stores one row per ACTIVE vendor: 4 receiving measures from warehouse-service and 3
 * of its own (licence coverage, tax invoices matching sales, registry checks passed). The portal
 * reads the last six rows (trend). A warehouse that does not answer leaves its measures null.
 */
export class ScorecardService {
  constructor(private readonly deps: Pick<Cradle, 'scorecardRepository' | 'profilesRepository' | 'settlementInvoices' | 'vendorRegistry' | 'upstreams' | 'runInTransaction' | 'auditService' | 'logger'>) {}

  async rollupOne(vendorId: string, month: string): Promise<{ score: number | null; grade: string | null }> {
    const w = monthWindow(month);
    const [warehouse, profile, invoices, registry] = await Promise.all([
      this.deps.upstreams.call<WarehouseScore>('warehouse', 'GET', `/internal/wms/vendors/${vendorId}/scorecard?from=${w.fromDay}&to=${w.toDay}`).catch((err: unknown) => {
        this.deps.logger.warn({ err, vendorId }, 'warehouse scorecard unavailable; receiving measures left empty');
        return null;
      }),
      this.deps.profilesRepository.find(vendorId),
      this.deps.settlementInvoices.matchCounts(vendorId, w.from, w.to),
      this.deps.vendorRegistry.passCounts(vendorId, w.from, w.to),
    ]);
    const measures = measuresOf(warehouse, { coverage: (profile?.coverage ?? {}) as Record<string, string | null>, invoices, registry });
    const g = gradeOf(measures);
    await this.deps.runInTransaction((tx) => this.deps.scorecardRepository.upsert(tx, vendorId, month, { measures: measures, score: g.score, grade: g.grade }));
    return g;
  }

  /** Every ACTIVE vendor for one month (sequential: light on the warehouse). */
  async rollup(month: string = previousMonth(istDay())): Promise<number> {
    let after: string | undefined;
    let n = 0;
    for (;;) {
      const ids = await this.deps.profilesRepository.activeIds(after, 200);
      if (ids.length === 0) return n;
      for (const v of ids) {
        try {
          await this.rollupOne(v.id, month);
          n += 1;
        } catch (err) {
          this.deps.logger.error({ err, vendorId: v.id, month }, 'scorecard rollup failed for a vendor');
        }
      }
      after = ids.at(-1)?.id;
    }
  }

  /** Staff re-run (one vendor or all) for a month, audited (a whole-month run is recorded on the nil uuid). */
  async rerun(caller: Caller, body: { month: string; vendorId?: string; reason: string }) {
    await this.deps.runInTransaction((tx) =>
      this.deps.auditService.record(tx, actorOf(caller), { action: 'scorecard.rerun', targetType: 'profile', targetId: body.vendorId ?? '00000000-0000-0000-0000-000000000000', after: { month: body.month }, reason: body.reason }),
    );
    if (body.vendorId !== undefined) return { vendors: 1, ...(await this.rollupOne(body.vendorId, body.month)) };
    return { vendors: await this.rollup(body.month) };
  }

  async list(q: { month: string; grade?: string; cursor?: string; limit: number }) {
    const rows = await this.deps.scorecardRepository.month(q);
    const p = toPage(
      rows.map((r) => ({ ...r, id: r.vendorId })),
      q.limit,
    );
    return { ...p, items: p.items.map((r) => ({ vendorId: r.vendorId, month: r.month, score: r.score, grade: r.grade, measures: r.measures, computedAt: r.computedAt })) };
  }

  /** #108: the latest month with a six-month trend per measure (oldest first) and recommended actions. */
  async vendorScorecard(vc: VendorCaller) {
    const rows = (await this.deps.scorecardRepository.lastMonths(vc.vendorId, 6)).reverse();
    const latest = rows.at(-1);
    if (latest === undefined) return { period: null, month: null, grade: null, score: null, measures: [], actions: [] };
    const measures = latest.measures as unknown as Measure[];
    return {
      period: monthLabel(latest.month),
      month: latest.month,
      grade: latest.grade,
      score: latest.score,
      measures: measures.map((m) => ({ ...m, trend: rows.map((r) => (r.measures as unknown as Measure[]).find((x) => x.key === m.key)?.value ?? null) })),
      actions: actionsOf(measures),
    };
  }
}
