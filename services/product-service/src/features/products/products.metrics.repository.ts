import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

/** #16: live SKUs / brands now, and how many of them were already listed before `since`. */
export interface CatalogueCounts {
  skus: number;
  brands: number;
  skusBefore: number;
  brandsBefore: number;
}

/** #22: approvals in a range, submit → approve hours. */
export interface VerificationStats {
  approvals: number;
  p50: number | null;
  p90: number | null;
}

export interface Targets {
  skuTarget: number | null;
  brandTarget: number | null;
  version: number;
  updatedAt: Date;
}

const TARGETS = { skuTarget: true, brandTarget: true, version: true, updatedAt: true } as const;

/** D-76 catalogue metrics (products feature tables only). */
export class ProductsMetricsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /**
   * Active SKU = a live, active variant of a live, active PUBLISHED product. A SKU was listed when
   * both its product was approved (or published, for rows before approvedAt existed) and the
   * variant existed.
   */
  async catalogue(since: Date): Promise<CatalogueCounts> {
    const [r] = await this.db.$queryRaw<CatalogueCounts[]>`
      SELECT count(*)::int AS skus,
        count(DISTINCT p."brandId")::int AS brands,
        count(*) FILTER (WHERE x."listedAt" < ${since})::int AS "skusBefore",
        count(DISTINCT p."brandId") FILTER (WHERE x."listedAt" < ${since})::int AS "brandsBefore"
      FROM "products" p
      JOIN "product_variants" v ON v."productId" = p."id"
      CROSS JOIN LATERAL (
        SELECT GREATEST(COALESCE(p."approvedAt", p."publishedAt"), v."createdAt") AS "listedAt"
      ) x
      WHERE p."status" = 'PUBLISHED' AND p."isActive" AND p."deletedAt" IS NULL
        AND v."isActive" AND v."deletedAt" IS NULL`;
    return r ?? { skus: 0, brands: 0, skusBefore: 0, brandsBefore: 0 };
  }

  async verification(gte: Date, lt: Date): Promise<VerificationStats> {
    const [r] = await this.db.$queryRaw<VerificationStats[]>`
      SELECT count(*)::int AS approvals,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY h)::float8 AS p50,
        percentile_cont(0.9) WITHIN GROUP (ORDER BY h)::float8 AS p90
      FROM (
        SELECT EXTRACT(EPOCH FROM ("approvedAt" - "submittedAt")) / 3600 AS h
        FROM "products"
        WHERE "approvedAt" >= ${gte} AND "approvedAt" < ${lt}
          AND "submittedAt" IS NOT NULL AND "submittedAt" <= "approvedAt"
      ) t`;
    return r ?? { approvals: 0, p50: null, p90: null };
  }

  async targets(): Promise<Targets> {
    const row = await this.db.productSetting.findUnique({ where: { id: 1 }, select: TARGETS });
    // The migration inserts the row; a missing one means no target yet.
    return row ?? { skuTarget: null, brandTarget: null, version: 0, updatedAt: new Date(0) };
  }

  /** Locks the one settings row (created when missing) for a versioned write. */
  async lockTargets(tx: Tx): Promise<Targets> {
    await tx.$executeRaw`INSERT INTO "product_settings" ("id") VALUES (1) ON CONFLICT DO NOTHING`;
    const [row] = await tx.$queryRaw<Targets[]>`
      SELECT "skuTarget", "brandTarget", "version", "updatedAt"
      FROM "product_settings" WHERE "id" = 1 FOR UPDATE`;
    if (row === undefined) throw new Error('product_settings row missing');
    return row;
  }

  async saveTargets(
    tx: Tx,
    data: { skuTarget: number | null; brandTarget: number | null },
    actorUserId: string,
  ): Promise<Targets> {
    return await tx.productSetting.update({
      where: { id: 1 },
      data: { ...data, version: { increment: 1 }, updatedByUserId: actorUserId },
      select: TARGETS,
    });
  }
}
