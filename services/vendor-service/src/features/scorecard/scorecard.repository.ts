import type { Tx } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type ScorecardRow = Prisma.VndScorecardMonthGetPayload<object>;

/** The only place that touches vendor_scorecard_months. */
export class ScorecardRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  upsert(tx: Tx, vendorId: string, month: string, data: { measures: object; score: number | null; grade: string | null }) {
    return tx.vndScorecardMonth.upsert({
      where: { vendorId_month: { vendorId, month } },
      create: { vendorId, month, ...data },
      update: { ...data, computedAt: new Date() },
    });
  }

  lastMonths(vendorId: string, n: number): Promise<ScorecardRow[]> {
    return this.deps.db.vndScorecardMonth.findMany({ where: { vendorId }, orderBy: { month: 'desc' }, take: n });
  }

  /** Staff list of one month (keyset on vendorId). */
  month(q: { month: string; grade?: string; cursor?: string; limit: number }) {
    return this.deps.db.vndScorecardMonth.findMany({
      where: { month: q.month, ...(q.grade === undefined ? {} : { grade: q.grade }) },
      orderBy: { vendorId: 'asc' },
      take: q.limit + 1,
      ...(q.cursor === undefined ? {} : { cursor: { vendorId_month: { vendorId: q.cursor, month: q.month } }, skip: 1 }),
    });
  }
}
