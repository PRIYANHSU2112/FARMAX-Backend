import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, toPage, withPrismaErrors } from '@farmx/database';
import type { AdReviewTermKind, Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type { Prisma } from '@farmx/database/client';

const CREATIVE = {
  id: true,
  advertiserId: true,
  name: true,
  source: true,
  templateCode: true,
  format: true,
  productId: true,
  variantId: true,
  layers: true,
  renditions: true,
  precheck: true,
  precheckAt: true,
  status: true,
  needsClinical: true,
  createdBy: true,
  updatedBy: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type CreativeRow = Prisma.AdCreativeGetPayload<{ select: typeof CREATIVE }>;

const TERM = {
  id: true,
  kind: true,
  term: true,
  suggestion: true,
  note: true,
  createdBy: true,
  createdAt: true,
} as const;

export type TermRow = Prisma.AdReviewTermGetPayload<{ select: typeof TERM }>;

export interface TermListQuery {
  kind?: AdReviewTermKind;
  q?: string;
  cursor?: string;
  limit: number;
}

/** ad_creatives (Creative Studio) and ad_review_terms (review words). */
export class CreativesRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  create(tx: Tx, data: Prisma.AdCreativeUncheckedCreateInput): Promise<CreativeRow> {
    return tx.adCreative.create({ data, select: CREATIVE });
  }

  find(id: string, tx: Tx | Cradle['db'] = this.db): Promise<CreativeRow | null> {
    return tx.adCreative.findUnique({ where: { id }, select: CREATIVE });
  }

  /** FOR UPDATE: an edit; FOR SHARE: a booking freezing the version it sends to review. */
  /** Format, status, version and placement images of creatives (serving index, conditions). */
  media(ids: readonly string[], tx: Tx | Cradle['db'] = this.db) {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      tx.adCreative.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, format: true, status: true, version: true, renditions: true },
      }),
    );
  }

  async lock(tx: Tx, id: string, mode: 'UPDATE' | 'SHARE'): Promise<CreativeRow | null> {
    if (mode === 'UPDATE')
      await tx.$queryRaw`SELECT 1 FROM "ad_creatives" WHERE "id" = ${id}::uuid FOR UPDATE`;
    else await tx.$queryRaw`SELECT 1 FROM "ad_creatives" WHERE "id" = ${id}::uuid FOR SHARE`;
    return this.find(id, tx);
  }

  update(tx: Tx, id: string, data: Prisma.AdCreativeUncheckedUpdateInput): Promise<CreativeRow> {
    return tx.adCreative.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: CREATIVE,
    });
  }

  async list(
    advertiserId: string,
    query: { cursor?: string; limit: number },
  ): Promise<Paginated<CreativeRow>> {
    const rows = await withPrismaErrors(() =>
      this.db.adCreative.findMany({
        where: { advertiserId },
        select: CREATIVE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...cursorArgs(query),
      }),
    );
    return toPage(rows, query.limit);
  }

  /** Every review word (a few hundred at most; the service caches them). */
  allTerms(): Promise<TermRow[]> {
    return withPrismaErrors(() =>
      this.db.adReviewTerm.findMany({ select: TERM, orderBy: [{ kind: 'asc' }, { term: 'asc' }] }),
    );
  }

  async listTerms(query: TermListQuery): Promise<Paginated<TermRow>> {
    const rows = await withPrismaErrors(() =>
      this.db.adReviewTerm.findMany({
        where: {
          ...(query.kind === undefined ? {} : { kind: query.kind }),
          ...(query.q === undefined
            ? {}
            : { term: { contains: query.q.toLowerCase(), mode: 'insensitive' } }),
        },
        select: TERM,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...cursorArgs(query),
      }),
    );
    return toPage(rows, query.limit);
  }

  findTerm(id: string, tx: Tx): Promise<TermRow | null> {
    return tx.adReviewTerm.findUnique({ where: { id }, select: TERM });
  }

  createTerm(tx: Tx, data: Prisma.AdReviewTermUncheckedCreateInput): Promise<TermRow> {
    return withPrismaErrors(() => tx.adReviewTerm.create({ data, select: TERM }));
  }

  async deleteTerm(tx: Tx, id: string): Promise<void> {
    await tx.adReviewTerm.delete({ where: { id } });
  }

  /** How these creatives were made: Studio or uploaded (Studio adoption). */
  async sourceCounts(ids: readonly string[]): Promise<Record<string, number>> {
    if (ids.length === 0) return {};
    const rows = await withPrismaErrors(() =>
      this.db.adCreative.groupBy({
        by: ['source'],
        where: { id: { in: [...ids] } },
        _count: { _all: true },
      }),
    );
    return Object.fromEntries(rows.map((r) => [r.source, r._count._all]));
  }
}
