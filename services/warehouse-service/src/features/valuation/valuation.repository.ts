import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';

export type PeriodRow = Prisma.WmsValuationPeriodGetPayload<object>;
export type SnapshotRow = Prisma.WmsValuationSnapshotGetPayload<object>;
export type SnapshotInsert = Prisma.WmsValuationSnapshotCreateManyInput;

const PHYS = Prisma.sql`(p."qcHold" + p."available" + p."reserved" + p."picked" + p."packed" + p."quarantined" + p."damaged" + p."expired" + p."returned")`;
const whIn = (col: Prisma.Sql, scope: WarehouseScope, warehouseId?: string) =>
  warehouseId !== undefined
    ? Prisma.sql`${col} = ${warehouseId}::uuid`
    : scope === 'ALL'
      ? Prisma.sql`true`
      : Prisma.sql`${col} = ANY(${[...scope]}::uuid[])`;

/** A costed GRN line of FarmX stock: PO price × accepted qty + its share of the landed charges. */
export interface CostedReceipt {
  warehouseId: string;
  variantId: string;
  receivingId: string;
  lineNo: number;
  at: Date;
  qty: number;
  valuePaise: bigint;
}

/** Only place that touches valuation periods / snapshots and receiving charges (D-77 W21.09). */
export class ValuationRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  // ── landed charges ──

  receiving(id: string) {
    return withPrismaErrors(() =>
      this.db.wmsReceiving.findUnique({ where: { id }, select: { id: true, warehouseId: true, status: true, rcvNo: true } }),
    );
  }

  /** The receiving row locked (a charge must land before its GRN is posted). */
  async lockReceiving(tx: Tx, id: string) {
    const [r] = await tx.$queryRaw<{ status: string }[]>`
      SELECT "status"::text AS "status" FROM "warehouse_receivings" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return r ?? null;
  }

  charges(receivingId: string) {
    return withPrismaErrors(() =>
      this.db.wmsReceivingCharge.findMany({ where: { receivingId }, orderBy: { createdAt: 'asc' } }),
    );
  }

  addCharge(tx: Tx, data: Prisma.WmsReceivingChargeUncheckedCreateInput) {
    return tx.wmsReceivingCharge.create({ data });
  }

  // ── run inputs ──

  /** FarmX-owned on-hand per warehouse × SKU (now: the run's closing quantity). */
  closing(): Promise<{ warehouseId: string; variantId: string; qty: number }[]> {
    return this.db.$queryRaw`
      SELECT p."warehouseId", p."variantId", SUM(${PHYS})::int AS "qty"
      FROM "warehouse_stock_positions" p
      WHERE p."ownerType" = 'FARMX'
      GROUP BY 1, 2 HAVING SUM(${PHYS}) > 0`;
  }

  /**
   * Costed GRN lines before `lt` (FarmX stock): accepted qty (counted − damaged) × PO line price,
   * plus the receiving's landed charges split by line value. Lines without a PO price are skipped
   * (their units end up without basis).
   */
  costedReceipts(lt: Date): Promise<CostedReceipt[]> {
    return this.db.$queryRaw<CostedReceipt[]>`
      WITH rl AS (
        SELECT r."warehouseId", l."variantId", r."id" AS "receivingId", l."lineNo", r."grnPostedAt" AS "at",
          GREATEST(l."countedQty" - l."damagedQty", 0) AS "qty",
          GREATEST(l."countedQty" - l."damagedQty", 0) * pl."unitPrice" * 100 AS "base"
        FROM "warehouse_receivings" r
        JOIN "warehouse_receiving_lines" l ON l."receivingId" = r."id"
        JOIN "warehouse_restock_lines" pl ON pl."requestId" = l."restockRequestId" AND pl."variantId" = l."variantId"
        WHERE r."status" = 'GRN_POSTED' AND r."grnPostedAt" < ${lt.toISOString()}::timestamptz AT TIME ZONE 'UTC'
          AND COALESCE(l."ownerType", 'FARMX') = 'FARMX' AND pl."unitPrice" IS NOT NULL
      ), tot AS (SELECT "receivingId", SUM("base") AS "base" FROM rl GROUP BY 1),
      ch AS (SELECT "receivingId", SUM("amountPaise") AS "amt" FROM "warehouse_receiving_charges" GROUP BY 1)
      SELECT rl."warehouseId", rl."variantId", rl."receivingId", rl."lineNo", rl."at", rl."qty"::int AS "qty",
        ROUND(rl."base" + COALESCE(ch."amt", 0) * rl."base" / NULLIF(tot."base", 0))::bigint AS "valuePaise"
      FROM rl JOIN tot ON tot."receivingId" = rl."receivingId"
      LEFT JOIN ch ON ch."receivingId" = rl."receivingId"
      WHERE rl."qty" > 0`;
  }

  snapshotsOf(period: string, tx?: Tx): Promise<SnapshotRow[]> {
    return withPrismaErrors(() => (tx ?? this.db).wmsValuationSnapshot.findMany({ where: { period } }));
  }

  /** Latest period strictly before `period` that has snapshots. */
  async previousPeriod(period: string, tx?: Tx): Promise<string | null> {
    const r = await (tx ?? this.db).wmsValuationSnapshot.findFirst({
      where: { period: { lt: period } },
      orderBy: { period: 'desc' },
      select: { period: true },
    });
    return r?.period ?? null;
  }

  // ── periods ──

  period(period: string, tx?: Tx) {
    return withPrismaErrors(() => (tx ?? this.db).wmsValuationPeriod.findUnique({ where: { period } }));
  }

  periods(limit: number) {
    return withPrismaErrors(() => this.db.wmsValuationPeriod.findMany({ orderBy: { period: 'desc' }, take: limit }));
  }

  /** Creates the period row if missing, then locks it (runs and decisions of one month serialize). */
  async lockPeriod(tx: Tx, period: string): Promise<PeriodRow> {
    await tx.$executeRaw`
      INSERT INTO "warehouse_valuation_periods" ("period", "status", "method", "runAt")
      VALUES (${period}, 'DRAFT', 'WAC', now() AT TIME ZONE 'UTC') ON CONFLICT ("period") DO NOTHING`;
    await tx.$queryRaw`SELECT 1 FROM "warehouse_valuation_periods" WHERE "period" = ${period} FOR UPDATE`;
    return tx.wmsValuationPeriod.findUniqueOrThrow({ where: { period } });
  }

  updatePeriod(tx: Tx, period: string, data: Prisma.WmsValuationPeriodUncheckedUpdateInput) {
    return tx.wmsValuationPeriod.update({ where: { period }, data: { ...data, version: { increment: 1 } } });
  }

  async replaceSnapshots(tx: Tx, period: string, rows: readonly SnapshotInsert[]) {
    await tx.wmsValuationSnapshot.deleteMany({ where: { period } });
    for (let i = 0; i < rows.length; i += 1000)
      await tx.wmsValuationSnapshot.createMany({ data: rows.slice(i, i + 1000) });
  }

  // ── reads ──

  snapshots(
    scope: WarehouseScope,
    f: { period: string; warehouseId?: string; q?: string; missing?: boolean },
    limit: number,
    after: [string, string] | null,
  ) {
    return this.db.$queryRaw<(SnapshotRow & { sku: string | null; name: string | null })[]>`
      SELECT s.*, v."sku", v."name"
      FROM "warehouse_valuation_snapshots" s
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId"
      WHERE s."period" = ${f.period} AND ${whIn(Prisma.sql`s."warehouseId"`, scope, f.warehouseId)}
        ${f.missing === true ? Prisma.sql`AND s."basisMissingQty" > 0` : Prisma.empty}
        ${f.q === undefined ? Prisma.empty : Prisma.sql`AND (v."sku" ILIKE ${`%${f.q}%`} OR v."name" ILIKE ${`%${f.q}%`})`}
        ${after === null ? Prisma.empty : Prisma.sql`AND (s."warehouseId", s."variantId") > (${after[0]}::uuid, ${after[1]}::uuid)`}
      ORDER BY s."warehouseId", s."variantId"
      LIMIT ${limit + 1}`;
  }

  totals(scope: WarehouseScope, period: string, warehouseId?: string) {
    return this.db.$queryRaw<
      { warehouseId: string; skus: number; qty: number; wac: string; fifo: string; missing: number; poPriced: number }[]
    >`
      SELECT s."warehouseId", count(*)::int AS "skus", SUM(s."qty")::int AS "qty",
        COALESCE(SUM(s."wacValuePaise"), 0)::text AS "wac", COALESCE(SUM(s."fifoValuePaise"), 0)::text AS "fifo",
        SUM(s."basisMissingQty")::int AS "missing",
        (count(*) FILTER (WHERE s."costBasis" = 'PO_PRICE'))::int AS "poPriced"
      FROM "warehouse_valuation_snapshots" s
      WHERE s."period" = ${period} AND ${whIn(Prisma.sql`s."warehouseId"`, scope, warehouseId)}
      GROUP BY 1`;
  }

  /** Latest WAC per warehouse × SKU (any period), for the one cost function. */
  async latestWac(warehouseIds: readonly string[], variantIds: readonly string[]): Promise<Map<string, bigint>> {
    if (warehouseIds.length === 0 || variantIds.length === 0) return new Map();
    const rows = await this.db.$queryRaw<{ warehouseId: string; variantId: string; unit: bigint }[]>`
      SELECT DISTINCT ON ("warehouseId", "variantId") "warehouseId", "variantId", "wacUnitPaise" AS "unit"
      FROM "warehouse_valuation_snapshots"
      WHERE "warehouseId" = ANY(${[...new Set(warehouseIds)]}::uuid[]) AND "variantId" = ANY(${[...new Set(variantIds)]}::uuid[])
        AND "wacUnitPaise" IS NOT NULL AND "costBasis" = 'WAC'
      ORDER BY "warehouseId", "variantId", "period" DESC`;
    return new Map(rows.map((r) => [`${r.warehouseId}:${r.variantId}`, r.unit]));
  }
}
