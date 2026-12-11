import type { Tx } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';

/** Units in custody of a position (everything that occupies shelf space). */
const CUSTODY = Prisma.sql`(p."qcHold" + p."available" + p."reserved" + p."picked" + p."packed"
  + p."quarantined" + p."damaged" + p."expired" + p."returned")`;

export interface BinUseRow {
  binId: string;
  units: number;
  kg: number;
  m3: number;
  /** Units whose weight / dimensions are unknown (left out of kg / m³). */
  unknownKg: number;
  unknownM3: number;
  variants: string[];
  batches: string[];
  available: number;
  qcHold: number;
  minExpiry: Date | null;
}

export interface BinStockRow {
  positionId: string;
  variantId: string;
  sku: string | null;
  name: string | null;
  batchId: string;
  batchNo: string | null;
  expiryDate: Date | null;
  ownerType: string;
  qcHold: number;
  available: number;
  reserved: number;
  picked: number;
  packed: number;
  quarantined: number;
  damaged: number;
  expired: number;
  returned: number;
  receivedAt: Date;
}

/**
 * D-74 W8: bin occupancy computed from stock positions × variant unit weight / volume (decision
 * 13: never kept in counters). Read-only; the stock feature owns positions and freezes.
 */
export class StockBinsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  use(
    where: { binIds: readonly string[] } | { warehouseId: string },
    tx?: Tx,
  ): Promise<BinUseRow[]> {
    const filter =
      'binIds' in where
        ? Prisma.sql`p."binId" = ANY(${[...new Set(where.binIds)]}::uuid[])`
        : Prisma.sql`p."warehouseId" = ${where.warehouseId}::uuid AND p."binId" IS NOT NULL`;
    if ('binIds' in where && where.binIds.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).$queryRaw<BinUseRow[]>`
      SELECT p."binId",
        sum(${CUSTODY})::int AS "units",
        coalesce(sum(${CUSTODY} * v."weightGrams") / 1000.0, 0)::float8 AS "kg",
        coalesce(sum(${CUSTODY} * (v."lengthMm"::float8 * v."widthMm" * v."heightMm") / 1e9), 0)::float8 AS "m3",
        sum(CASE WHEN v."weightGrams" IS NULL THEN ${CUSTODY} ELSE 0 END)::int AS "unknownKg",
        sum(CASE WHEN v."lengthMm" IS NULL OR v."widthMm" IS NULL OR v."heightMm" IS NULL
          THEN ${CUSTODY} ELSE 0 END)::int AS "unknownM3",
        array_agg(DISTINCT p."variantId") AS "variants",
        array_agg(DISTINCT p."batchId") AS "batches",
        sum(p."available")::int AS "available",
        sum(p."qcHold")::int AS "qcHold",
        min(p."expiryDate") AS "minExpiry"
      FROM "warehouse_stock_positions" p
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
      WHERE ${filter} AND ${CUSTODY} > 0
      GROUP BY p."binId"`;
  }

  /** Catalog category ids (whole paths) of the stock in these bins (segregation checks). */
  categories(binIds: readonly string[], tx?: Tx): Promise<{ binId: string; categoryId: string }[]> {
    if (binIds.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).$queryRaw<{ binId: string; categoryId: string }[]>`
      SELECT DISTINCT p."binId", c AS "categoryId"
      FROM "warehouse_stock_positions" p
      JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId",
        unnest(v."categoryPath") AS c
      WHERE p."binId" = ANY(${[...new Set(binIds)]}::uuid[]) AND ${CUSTODY} > 0`;
  }

  /** Inserts one open freeze per bin; returns the bins another count already froze. */
  async freeze(
    tx: Tx,
    warehouseId: string,
    binIds: readonly string[],
    countTaskId: string,
    userId: string,
  ): Promise<string[]> {
    const bins = [...new Set(binIds)];
    const got = await tx.$queryRaw<{ binId: string }[]>`
      INSERT INTO "warehouse_bin_freezes" ("id", "warehouseId", "binId", "countTaskId", "frozenBy", "frozenAt")
      SELECT t.id, ${warehouseId}::uuid, t.b, ${countTaskId}::uuid, ${userId}::uuid, now()
      FROM unnest(${bins.map(() => uuidv7())}::uuid[], ${bins}::uuid[]) AS t(id, b)
      ON CONFLICT ("binId") WHERE "releasedAt" IS NULL DO NOTHING
      RETURNING "binId"`;
    const ok = new Set(got.map((r) => r.binId));
    return binIds.filter((b) => !ok.has(b));
  }

  async releaseFreezes(
    tx: Tx,
    countTaskId: string,
    binIds: readonly string[] | null,
    reason: string,
    userId: string | null,
  ): Promise<number> {
    const r = await tx.wmsBinFreeze.updateMany({
      where: {
        countTaskId,
        releasedAt: null,
        ...(binIds === null ? {} : { binId: { in: [...binIds] } }),
      },
      data: { releasedAt: new Date(), releasedBy: userId, releaseReason: reason },
    });
    return r.count;
  }

  /** Open freezes of a count (bins still frozen). */
  async frozenOf(countTaskId: string, tx?: Tx): Promise<string[]> {
    const rows = await (tx ?? this.db).wmsBinFreeze.findMany({
      where: { countTaskId, releasedAt: null },
      select: { binId: true },
    });
    return rows.map((r) => r.binId);
  }

  /** Open freezes per count (alerts: bins frozen too long). */
  async openFreezeCounts(): Promise<Map<string, number>> {
    const rows = await this.db.wmsBinFreeze.groupBy({
      by: ['countTaskId'],
      where: { releasedAt: null },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.countTaskId, r._count._all]));
  }

  /** Bins of a warehouse that hold any on-shelf stock of these SKUs (count scope SKU / ABC). */
  async binsHolding(warehouseId: string, variantIds: readonly string[]): Promise<string[]> {
    if (variantIds.length === 0) return [];
    const rows = await this.db.$queryRaw<{ binId: string }[]>`
      SELECT DISTINCT p."binId" FROM "warehouse_stock_positions" p
      WHERE p."warehouseId" = ${warehouseId}::uuid AND p."variantId" = ANY(${[...variantIds]}::uuid[])
        AND p."binId" IS NOT NULL AND ${CUSTODY} > 0
      LIMIT 2001`;
    return rows.map((r) => r.binId);
  }

  /** SKUs of an ABC class at a warehouse (class set by the nightly velocity job). */
  async variantsOfAbc(warehouseId: string, abcClass: string): Promise<string[]> {
    const rows = await this.db.wmsStockSummary.findMany({
      where: { warehouseId, abcClass },
      select: { variantId: true },
      take: 5000,
    });
    return rows.map((r) => r.variantId);
  }

  async frozen(binIds: readonly string[], tx?: Tx): Promise<string[]> {
    if (binIds.length === 0) return [];
    const rows = await (tx ?? this.db).$queryRaw<{ binId: string }[]>`
      SELECT DISTINCT "binId" FROM "warehouse_bin_freezes"
      WHERE "binId" = ANY(${[...new Set(binIds)]}::uuid[]) AND "releasedAt" IS NULL`;
    return rows.map((r) => r.binId);
  }

  /** Stock rows of one bin (bin details screen). */
  stock(binId: string): Promise<BinStockRow[]> {
    return this.db.$queryRaw<BinStockRow[]>`
      SELECT p."id" AS "positionId", p."variantId", v."sku", v."name", p."batchId", b."batchNo",
        p."expiryDate", p."ownerType"::text AS "ownerType", p."qcHold", p."available", p."reserved",
        p."picked", p."packed", p."quarantined", p."damaged", p."expired", p."returned", p."receivedAt"
      FROM "warehouse_stock_positions" p
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
      LEFT JOIN "warehouse_batches" b ON b."id" = p."batchId"
      WHERE p."binId" = ${binId}::uuid AND ${CUSTODY} > 0
      ORDER BY p."expiryDate" ASC NULLS LAST, p."id"
      LIMIT 200`;
  }

  /**
   * PICK_FACE bins under their min: AVAILABLE of the bin's fixed SKU (replenishment job). `bins`
   * come from storage (id, fixed variant, min / max).
   */
  async availableOf(
    pairs: readonly { binId: string; variantId: string }[],
  ): Promise<Map<string, number>> {
    if (pairs.length === 0) return new Map();
    const rows = await this.db.$queryRaw<{ binId: string; variantId: string; qty: number }[]>`
      SELECT p."binId", p."variantId", sum(p."available")::int AS "qty"
      FROM "warehouse_stock_positions" p
      WHERE p."binId" = ANY(${[...new Set(pairs.map((x) => x.binId))]}::uuid[])
      GROUP BY p."binId", p."variantId"`;
    return new Map(rows.map((r) => [`${r.binId}|${r.variantId}`, r.qty]));
  }

  /** AVAILABLE, released stock of a SKU in storage bins of a warehouse, FEFO (replenishment source). */
  sources(warehouseId: string, variantId: string, excludeBinId: string) {
    return this.db.$queryRaw<
      {
        positionId: string;
        binId: string;
        batchId: string;
        available: number;
        expiryDate: Date | null;
      }[]
    >`
      SELECT p."id" AS "positionId", p."binId", p."batchId", p."available", p."expiryDate"
      FROM "warehouse_stock_positions" p
      WHERE p."warehouseId" = ${warehouseId}::uuid AND p."variantId" = ${variantId}::uuid
        AND p."binId" IS NOT NULL AND p."binId" <> ${excludeBinId}::uuid AND p."available" > 0
        AND p."batchId" NOT IN (SELECT "id" FROM "warehouse_batches" WHERE "qualityBlocked")
      ORDER BY p."expiryDate" ASC NULLS LAST, p."id"
      LIMIT 20`;
  }
}
