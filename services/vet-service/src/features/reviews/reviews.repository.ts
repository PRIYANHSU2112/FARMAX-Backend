import { type Tx, prismaErrorCode } from '@farmx/database';
import { type Database, Prisma } from '@farmx/database/client';

export type ReviewRow = NonNullable<Awaited<ReturnType<ReviewsRepository['byId']>>>;

const VISIBLE = { public: true, hiddenAt: null } as const;

/** `vet_reviews`. */
export class ReviewsRepository {
  constructor(private readonly deps: { db: Database }) {}

  /** One per consultation: a second insert → null (unique). */
  async create(tx: Tx, data: Prisma.VetReviewUncheckedCreateInput) {
    try {
      return await tx.vetReview.create({ data });
    } catch (err) {
      if (prismaErrorCode(err) === 'P2002') return null;
      throw err;
    }
  }

  byId(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).vetReview.findUnique({ where: { id } });
  }

  byConsultations(ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return this.deps.db.vetReview.findMany({ where: { consultationId: { in: [...ids] } } });
  }

  /** Public, not hidden reviews of a vet, newest first (keyset on id). */
  visibleOfVet(vetId: string, cursor: string | undefined, take: number) {
    return this.deps.db.vetReview.findMany({
      where: { vetId, ...VISIBLE, ...(cursor === undefined ? {} : { id: { lt: cursor } }) },
      orderBy: { id: 'desc' },
      take,
    });
  }

  /** Every review of a vet that counts (not hidden), incl. private ones (the vet's own view). */
  countedOfVet(vetId: string, cursor: string | undefined, take: number) {
    return this.deps.db.vetReview.findMany({
      where: { vetId, hiddenAt: null, ...(cursor === undefined ? {} : { id: { lt: cursor } }) },
      orderBy: { id: 'desc' },
      take,
    });
  }

  adminList(q: { vetIds?: readonly string[]; hidden?: boolean; cursor?: string; take: number }) {
    return this.deps.db.vetReview.findMany({
      where: {
        ...(q.vetIds === undefined ? {} : { vetId: { in: [...q.vetIds] } }),
        ...(q.hidden === undefined
          ? {}
          : q.hidden
            ? { hiddenAt: { not: null } }
            : { hiddenAt: null }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  /** Reviews created in a range per rating, visible and hidden (index: createdAt). */
  async stats({ gte, lt }: { gte: Date; lt: Date }, vetIds?: readonly string[]) {
    const scope =
      vetIds === undefined ? Prisma.empty : Prisma.sql`AND "vetId" = ANY (${[...vetIds]}::uuid[])`;
    return await this.deps.db.$queryRaw<{ rating: number; visible: number; hidden: number }[]>`
      SELECT "rating", count(*) FILTER (WHERE "hiddenAt" IS NULL)::int AS "visible",
        count(*) FILTER (WHERE "hiddenAt" IS NOT NULL)::int AS "hidden"
      FROM "vet_reviews"
      WHERE "createdAt" >= ${gte} AND "createdAt" < ${lt} ${scope}
      GROUP BY 1 ORDER BY 1`;
  }

  /** Guarded: only a visible review is hidden (1 row → adjust the totals once). */
  async hide(tx: Tx, id: string, by: string, reason: string): Promise<boolean> {
    const n = await tx.vetReview.updateMany({
      where: { id, hiddenAt: null },
      data: { hiddenAt: new Date(), hiddenBy: by, hiddenReason: reason },
    });
    return n.count === 1;
  }

  async unhide(tx: Tx, id: string): Promise<boolean> {
    const n = await tx.vetReview.updateMany({
      where: { id, hiddenAt: { not: null } },
      data: { hiddenAt: null, hiddenBy: null, hiddenReason: null },
    });
    return n.count === 1;
  }

  /** Report: reviews per vet in a period (counted only). */
  statsByVet(from: Date, to: Date) {
    return this.deps.db.vetReview.groupBy({
      by: ['vetId'],
      where: { hiddenAt: null, createdAt: { gte: from, lt: to } },
      _count: { _all: true },
      _avg: { rating: true },
    });
  }
}
