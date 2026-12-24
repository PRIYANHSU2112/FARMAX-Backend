import type { Tx } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';
import { SOR_MAX_DAYS, SOR_RETURN_BEFORE } from './stock.rules.js';

const NIL = '00000000-0000-0000-0000-000000000000';
/** Same in / out sets as the end-of-day reconciliation (`StockInboundRepository.dayFlows`). */
const IN = Prisma.sql`('RECEIPT','TRANSFER_IN','RETURN','OPENING')`;
const OUT = Prisma.sql`('ISSUE','TRANSFER_OUT','WRITE_OFF','RECEIPT_VOID','VENDOR_RETURN')`;
const PHYS = Prisma.sql`(s."qcHold" + s."available" + s."reserved" + s."picked" + s."packed" + s."quarantined" + s."damaged" + s."expired" + s."returned")`;
const PHYS_P = Prisma.sql`(p."qcHold" + p."available" + p."reserved" + p."picked" + p."packed" + p."quarantined" + p."damaged" + p."expired" + p."returned")`;
const PRICE = Prisma.sql`COALESCE(v."sellingPrice", v."mrp")`;
const whIn = (col: Prisma.Sql, ids: 'ALL' | readonly string[]) =>
  ids === 'ALL' ? Prisma.sql`TRUE` : Prisma.sql`${col} = ANY(${[...ids]}::uuid[])`;

export interface SnapshotRow {
  warehouseId: string;
  qcHold: number;
  available: number;
  reserved: number;
  quarantined: number;
  damaged: number;
  physical: number;
  pendingGrn: number;
  rejected: number;
  valueAmount: string;
  pricedUnits: number;
  sellingPricedUnits: number;
}
export interface VariantMoveRow {
  warehouseId: string;
  variantId: string;
  sku: string | null;
  name: string | null;
  imageUrl: string | null;
  issued7d: number;
  issuedPrev7d: number;
  onHand: number;
  lastIssuedAt: Date | null;
  velocityClass: string | null;
}

const n = (v: bigint | number | null | undefined) => Number(v ?? 0);

/** D-74 W1 read models built from the stock ledger / summary (owned by the stock feature). */
export class StockRollupsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** SET today's (or yesterday's) movement rows of one warehouse from the ledger (no increments). */
  async rebuildMovementDay(
    tx: Tx,
    warehouseId: string,
    day: Date,
    from: Date,
    to: Date,
  ): Promise<void> {
    await tx.$executeRaw`DELETE FROM "warehouse_movement_daily" WHERE "warehouseId" = ${warehouseId}::uuid AND "day" = ${day}::date`;
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "warehouse_movement_daily" ("warehouseId", "day", "rootCategoryId", "inbound", "outbound", "updatedAt")
      SELECT ${warehouseId}::uuid, ${day}::date, COALESCE(v."rootCategoryId", ${NIL}::uuid),
             COALESCE(SUM(m."qty") FILTER (WHERE m."type"::text IN ${IN}), 0),
             COALESCE(SUM(m."qty") FILTER (WHERE m."type"::text IN ${OUT}), 0), now()
      FROM "warehouse_stock_movements" m
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = m."variantId"
      WHERE m."warehouseId" = ${warehouseId}::uuid AND m."createdAt" >= ${from} AND m."createdAt" < ${to}
        AND (m."type"::text IN ${IN} OR m."type"::text IN ${OUT})
      GROUP BY 3`);
  }

  /** Per warehouse custody / physical / unposted / value (stats refresh, every minute). */
  async snapshot(ids: readonly string[]): Promise<SnapshotRow[]> {
    if (ids.length === 0) return [];
    const rows = await this.db.$queryRaw<
      {
        warehouseId: string;
        q: bigint;
        a: bigint;
        r: bigint;
        qu: bigint;
        d: bigint;
        p: bigint;
        pg: bigint;
        rj: bigint;
        value: Prisma.Decimal | null;
        priced: bigint;
        selling: bigint;
      }[]
    >(Prisma.sql`
      SELECT s."warehouseId", SUM(s."qcHold") AS "q", SUM(s."available") AS "a", SUM(s."reserved" + s."picked" + s."packed") AS "r",
             SUM(s."quarantined") AS "qu", SUM(s."damaged") AS "d", SUM(${PHYS}) AS "p",
             SUM(s."pendingGrnQty") AS "pg", SUM(s."rejectedUnpostedQty") AS "rj",
             COALESCE(SUM(${PHYS} * ${PRICE}), 0) AS "value",
             COALESCE(SUM(${PHYS}) FILTER (WHERE ${PRICE} IS NOT NULL), 0) AS "priced",
             COALESCE(SUM(${PHYS}) FILTER (WHERE v."sellingPrice" IS NOT NULL), 0) AS "selling"
      FROM "warehouse_stock_summary" s
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId"
      WHERE s."warehouseId" = ANY(${[...ids]}::uuid[])
      GROUP BY s."warehouseId"`);
    return rows.map((r) => ({
      warehouseId: r.warehouseId,
      qcHold: n(r.q),
      available: n(r.a),
      reserved: n(r.r),
      quarantined: n(r.qu),
      damaged: n(r.d),
      physical: n(r.p),
      pendingGrn: n(r.pg),
      rejected: n(r.rj),
      valueAmount: (r.value ?? new Prisma.Decimal(0)).toFixed(2),
      pricedUnits: n(r.priced),
      sellingPricedUnits: n(r.selling),
    }));
  }

  /** Batches with available stock expiring before `cutoff`, per warehouse. */
  async nearExpiryBatches(
    ids: 'ALL' | readonly string[],
    cutoff: Date,
  ): Promise<Map<string, number>> {
    const rows = await this.db.$queryRaw<{ warehouseId: string; n: bigint }[]>(Prisma.sql`
      SELECT p."warehouseId", COUNT(DISTINCT p."batchId") AS "n"
      FROM "warehouse_stock_positions" p JOIN "warehouse_batches" b ON b."id" = p."batchId"
      WHERE p."available" > 0 AND b."expiryDate" IS NOT NULL AND b."expiryDate" < ${cutoff} AND ${whIn(Prisma.sql`p."warehouseId"`, ids)}
      GROUP BY 1`);
    return new Map(rows.map((r) => [r.warehouseId, n(r.n)]));
  }

  /** In / out per day (≤ 92 days) from the read model. */
  async trend(ids: 'ALL' | readonly string[], from: Date, to: Date) {
    const rows = await this.db.$queryRaw<{ day: Date; i: bigint; o: bigint }[]>(Prisma.sql`
      SELECT "day", SUM("inbound") AS "i", SUM("outbound") AS "o" FROM "warehouse_movement_daily"
      WHERE "day" >= ${from}::date AND "day" <= ${to}::date AND ${whIn(Prisma.sql`"warehouseId"`, ids)}
      GROUP BY "day" ORDER BY "day"`);
    return rows.map((r) => ({
      day: r.day.toISOString().slice(0, 10),
      inbound: n(r.i),
      outbound: n(r.o),
    }));
  }

  /** D-78 C31: one SKU per IST day, from the ledger (the daily rollup is per category only). */
  async trendOfVariant(ids: 'ALL' | readonly string[], variantId: string, from: Date, to: Date) {
    const inside = Prisma.sql`('QC_HOLD','AVAILABLE','RESERVED','PICKED','PACKED','QUARANTINED','DAMAGED','EXPIRED','RETURNED')`;
    const rows = await this.db.$queryRaw<{ day: string; i: bigint; o: bigint }[]>(Prisma.sql`
      SELECT to_char(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS "day",
        COALESCE(SUM("qty") FILTER (WHERE COALESCE("toStatus"::text, '') IN ${inside} AND NOT COALESCE("fromStatus"::text, '') IN ${inside}), 0) AS "i",
        COALESCE(SUM("qty") FILTER (WHERE COALESCE("fromStatus"::text, '') IN ${inside} AND NOT COALESCE("toStatus"::text, '') IN ${inside}), 0) AS "o"
      FROM "warehouse_stock_movements"
      WHERE "variantId" = ${variantId}::uuid
        AND "createdAt" >= ${from}::date - INTERVAL '330 minutes' AND "createdAt" < ${to}::date + 1 - INTERVAL '330 minutes'
        AND ${whIn(Prisma.sql`"warehouseId"`, ids)}
      GROUP BY 1 ORDER BY 1`);
    return rows.map((r) => ({ day: r.day, inbound: n(r.i), outbound: n(r.o) }));
  }

  async byCategory(ids: 'ALL' | readonly string[], from: Date, to: Date) {
    const rows = await this.db.$queryRaw<
      { rootCategoryId: string; i: bigint; o: bigint }[]
    >(Prisma.sql`
      SELECT "rootCategoryId", SUM("inbound") AS "i", SUM("outbound") AS "o" FROM "warehouse_movement_daily"
      WHERE "day" >= ${from}::date AND "day" <= ${to}::date AND ${whIn(Prisma.sql`"warehouseId"`, ids)}
      GROUP BY 1 ORDER BY SUM("inbound") + SUM("outbound") DESC LIMIT 20`);
    return rows.map((r) => ({
      rootCategoryId: r.rootCategoryId === NIL ? null : r.rootCategoryId,
      inbound: n(r.i),
      outbound: n(r.o),
    }));
  }

  /** In / out of one day per warehouse (overview rows). */
  async dayByWarehouse(
    ids: 'ALL' | readonly string[],
    day: Date,
  ): Promise<Map<string, { inbound: number; outbound: number }>> {
    const rows = await this.db.$queryRaw<
      { warehouseId: string; i: bigint; o: bigint }[]
    >(Prisma.sql`
      SELECT "warehouseId", SUM("inbound") AS "i", SUM("outbound") AS "o" FROM "warehouse_movement_daily"
      WHERE "day" = ${day}::date AND ${whIn(Prisma.sql`"warehouseId"`, ids)} GROUP BY 1`);
    return new Map(rows.map((r) => [r.warehouseId, { inbound: n(r.i), outbound: n(r.o) }]));
  }

  async velocityCounts(ids: 'ALL' | readonly string[]) {
    const rows = await this.db.$queryRaw<{ c: string | null; n: bigint }[]>(Prisma.sql`
      SELECT s."velocityClass" AS "c", COUNT(*) AS "n" FROM "warehouse_stock_summary" s
      WHERE ${PHYS} > 0 AND ${whIn(Prisma.sql`s."warehouseId"`, ids)} GROUP BY 1`);
    return new Map(rows.map((r) => [r.c, n(r.n)]));
  }

  async abcCounts(ids: 'ALL' | readonly string[]) {
    const rows = await this.db.$queryRaw<{ c: string | null; n: bigint }[]>(Prisma.sql`
      SELECT s."abcClass" AS "c", COUNT(*) AS "n" FROM "warehouse_stock_summary" s
      WHERE ${PHYS} > 0 AND ${whIn(Prisma.sql`s."warehouseId"`, ids)} GROUP BY 1`);
    return new Map(rows.map((r) => [r.c, n(r.n)]));
  }

  /** Top movers by units issued in the last 7 days (with the week before for the trend). */
  topMovers(ids: 'ALL' | readonly string[], limit: number) {
    return this.variantMoves(
      ids,
      Prisma.sql`s."issued7d" > 0`,
      Prisma.sql`s."issued7d" DESC, s."variantId"`,
      limit,
    );
  }

  /** In stock but nothing issued for `days` (never issued = oldest). */
  slowMoving(ids: 'ALL' | readonly string[], days: number, limit: number) {
    const cutoff = new Date(Date.now() - days * 86_400_000);
    return this.variantMoves(
      ids,
      Prisma.sql`${PHYS} > 0 AND (s."lastIssuedAt" IS NULL OR s."lastIssuedAt" < ${cutoff})`,
      Prisma.sql`s."lastIssuedAt" ASC NULLS FIRST, s."variantId"`,
      limit,
    );
  }

  private async variantMoves(
    ids: 'ALL' | readonly string[],
    where: Prisma.Sql,
    order: Prisma.Sql,
    limit: number,
  ): Promise<VariantMoveRow[]> {
    const rows = await this.db.$queryRaw<
      (Omit<VariantMoveRow, 'issued7d' | 'issuedPrev7d' | 'onHand'> & {
        i7: number;
        p7: number;
        oh: number;
      })[]
    >(Prisma.sql`
      SELECT s."warehouseId", s."variantId", v."sku", v."name", v."imageUrl", s."issued7d" AS "i7", s."issuedPrev7d" AS "p7",
             ${PHYS} AS "oh", s."lastIssuedAt", s."velocityClass"
      FROM "warehouse_stock_summary" s LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId"
      WHERE ${where} AND ${whIn(Prisma.sql`s."warehouseId"`, ids)}
      ORDER BY ${order} LIMIT ${limit}`);
    return rows.map(({ i7, p7, oh, ...r }) => ({
      ...r,
      issued7d: i7,
      issuedPrev7d: p7,
      onHand: oh,
    }));
  }

  /**
   * Units and value (selling price, else MRP) by age since the batch's first receipt (D-77: putaway
   * and transfers keep it) in bucket edges (days), optionally one owner model.
   */
  async ageing(ids: 'ALL' | readonly string[], edges: readonly number[], ownerType?: string) {
    const now = Date.now();
    const cases = edges.map(
      (d, i) => Prisma.sql`WHEN p."firstReceivedAt" >= ${new Date(now - d * 86_400_000)} THEN ${i}`,
    );
    const rows = await this.db.$queryRaw<
      { b: number; u: bigint; n: bigint; v: string }[]
    >(Prisma.sql`
      SELECT (CASE ${Prisma.join(cases, ' ')} ELSE ${edges.length} END)::int AS "b",
             SUM(${PHYS_P}) AS "u",
             COUNT(DISTINCT p."variantId") AS "n",
             COALESCE(SUM(${PHYS_P} * COALESCE(v."sellingPrice", v."mrp", 0)), 0)::text AS "v"
      FROM "warehouse_stock_positions" p
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
      WHERE ${whIn(Prisma.sql`p."warehouseId"`, ids)} ${ownerType === undefined ? Prisma.empty : Prisma.sql`AND p."ownerType"::text = ${ownerType}`}
      GROUP BY 1`);
    return new Map(rows.map((r) => [r.b, { units: n(r.u), skus: n(r.n), value: r.v }]));
  }

  /** D-77 W19.06, D-84: SOR units / value that have to be on their way back (10 days before the return window ends). */
  async sorReturnDue(ids: 'ALL' | readonly string[]) {
    const [r] = await this.db.$queryRaw<{ u: number; v: string }[]>(Prisma.sql`
      SELECT COALESCE(SUM(${PHYS_P}), 0)::int AS "u",
             COALESCE(SUM(${PHYS_P} * COALESCE(v."sellingPrice", v."mrp", 0)), 0)::text AS "v"
      FROM "warehouse_stock_positions" p
      LEFT JOIN "warehouse_ownership_rules" r
        ON r."status" = 'ACTIVE' AND r."vendorId" = p."vendorId" AND r."variantId" = p."variantId"
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
      WHERE p."ownerType" = 'SOR' AND ${whIn(Prisma.sql`p."warehouseId"`, ids)}
        AND p."challanDate" + LEAST(COALESCE(r."returnWindowDays", ${SOR_MAX_DAYS}::int), ${SOR_MAX_DAYS}::int) - ${SOR_RETURN_BEFORE}::int <= (now() AT TIME ZONE 'Asia/Kolkata')::date`);
    return { units: r?.u ?? 0, value: r?.v ?? '0' };
  }

  /** D-77 W19.01: vendor-owned units allocated to live shipments whose title has not passed yet (order line price). */
  async titlePending(ids: 'ALL' | readonly string[]) {
    const [r] = await this.db.$queryRaw<{ u: number; v: string }[]>(Prisma.sql`
      SELECT COALESCE(SUM(a."qty"), 0)::int AS "u", COALESCE(SUM(a."qty" * l."unitPrice"), 0)::text AS "v"
      FROM "warehouse_lot_allocations" a
      JOIN "warehouse_shipments" s ON s."id" = a."shipmentId"
      JOIN "warehouse_shipment_lines" l ON l."shipmentId" = a."shipmentId" AND l."lineNo" = a."lineNo"
      JOIN "warehouse_stock_positions" p ON p."id" = a."positionId"
      WHERE a."status" <> 'RELEASED' AND p."ownerType" <> 'FARMX' AND ${whIn(Prisma.sql`a."warehouseId"`, ids)}
        AND s."status" NOT IN ('FULFILLED', 'CANCELLED', 'RETURNED_TO_WAREHOUSE')
        AND NOT EXISTS (SELECT 1 FROM "warehouse_title_events" t
          WHERE t."sourceType" = 'ALLOCATION' AND t."sourceId" = a."id" AND t."eventKey" = 'TRANSFER')`);
    return { units: r?.u ?? 0, value: r?.v ?? '0' };
  }

  /**
   * Nightly velocity + ABC of one warehouse (one statement): issued units (ISSUE) in 7 / prev 7 / 30
   * days, last issue, FAST ≥ fast / MODERATE ≥ moderate per 30 days, SLOW = issued within deadDays,
   * else DEAD; ABC by issued value over 90 days (A first 80 %, B next 15 %, C rest / nothing issued).
   */
  async refreshVelocity(
    warehouseId: string,
    t: { fast: number; moderate: number; deadDays: number },
    now = new Date(),
  ): Promise<number> {
    const ago = (d: number) => new Date(now.getTime() - d * 86_400_000);
    return this.db.$executeRaw(Prisma.sql`
      WITH iss AS (
        SELECT "variantId", MAX("createdAt") AS "last",
               COALESCE(SUM("qty") FILTER (WHERE "createdAt" >= ${ago(7)}), 0) AS "d7",
               COALESCE(SUM("qty") FILTER (WHERE "createdAt" >= ${ago(14)} AND "createdAt" < ${ago(7)}), 0) AS "p7",
               COALESCE(SUM("qty") FILTER (WHERE "createdAt" >= ${ago(30)}), 0) AS "d30",
               SUM("qty") AS "d90"
        FROM "warehouse_stock_movements"
        WHERE "warehouseId" = ${warehouseId}::uuid AND "type" = 'ISSUE' AND "createdAt" >= ${ago(90)}
        GROUP BY 1
      ), val AS (
        SELECT s."variantId", COALESCE(i."d90", 0) * COALESCE(${PRICE}, 0) AS "value"
        FROM "warehouse_stock_summary" s
        LEFT JOIN iss i ON i."variantId" = s."variantId"
        LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId"
        WHERE s."warehouseId" = ${warehouseId}::uuid
      ), ranked AS (
        SELECT "variantId", "value",
               SUM("value") OVER (ORDER BY "value" DESC, "variantId" ROWS UNBOUNDED PRECEDING) - "value" AS "before",
               SUM("value") OVER () AS "total"
        FROM val
      )
      UPDATE "warehouse_stock_summary" s SET
        "lastIssuedAt" = COALESCE(i."last", s."lastIssuedAt"),
        "issued7d" = COALESCE(i."d7", 0), "issuedPrev7d" = COALESCE(i."p7", 0), "issued30d" = COALESCE(i."d30", 0),
        "velocityClass" = CASE WHEN COALESCE(i."d30", 0) >= ${t.fast} THEN 'FAST'
                               WHEN COALESCE(i."d30", 0) >= ${t.moderate} THEN 'MODERATE'
                               WHEN COALESCE(i."last", s."lastIssuedAt") >= ${ago(t.deadDays)} THEN 'SLOW' ELSE 'DEAD' END,
        "abcClass" = CASE WHEN r."total" <= 0 OR r."value" <= 0 THEN 'C' WHEN r."before" < r."total" * 0.8 THEN 'A'
                          WHEN r."before" < r."total" * 0.95 THEN 'B' ELSE 'C' END
      FROM ranked r LEFT JOIN iss i ON i."variantId" = r."variantId"
      WHERE s."warehouseId" = ${warehouseId}::uuid AND s."variantId" = r."variantId"`);
  }

  /** Alerts: SKUs at or below their reorder level (only SKUs with a threshold). */
  stockLevelAlerts(limit: number) {
    return this.db.$queryRaw<
      {
        warehouseId: string;
        variantId: string;
        sku: string | null;
        name: string | null;
        available: number;
        reorderLevel: number;
      }[]
    >`
      SELECT s."warehouseId", s."variantId", v."sku", v."name", s."available", t."reorderLevel"
      FROM "warehouse_stock_thresholds" t
      JOIN "warehouse_stock_summary" s ON s."warehouseId" = t."warehouseId" AND s."variantId" = t."variantId"
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId"
      WHERE t."reorderLevel" > 0 AND s."available" <= t."reorderLevel"
      ORDER BY s."available", s."variantId" LIMIT ${limit}`;
  }

  /** Alerts: batches with available stock expiring before `cutoff`. */
  async expiryAlerts(cutoff: Date, limit: number) {
    const rows = await this.db.$queryRaw<
      {
        warehouseId: string;
        batchId: string;
        batchNo: string;
        expiryDate: Date;
        name: string | null;
        units: bigint;
      }[]
    >`
      SELECT p."warehouseId", b."id" AS "batchId", b."batchNo", b."expiryDate", v."name", SUM(p."available") AS "units"
      FROM "warehouse_stock_positions" p
      JOIN "warehouse_batches" b ON b."id" = p."batchId"
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
      WHERE p."available" > 0 AND b."expiryDate" IS NOT NULL AND b."expiryDate" < ${cutoff}
      GROUP BY 1, 2, 3, 4, 5 ORDER BY b."expiryDate" LIMIT ${limit}`;
    return rows.map((r) => ({ ...r, units: Number(r.units) }));
  }

  /** Bins holding any custody stock (occupancy numerator). */
  async occupiedBins(ids: 'ALL' | readonly string[]): Promise<number> {
    const rows = await this.db.$queryRaw<{ n: bigint }[]>(Prisma.sql`
      SELECT COUNT(DISTINCT p."binId") AS "n" FROM "warehouse_stock_positions" p
      WHERE p."binId" IS NOT NULL AND (p."available" + p."reserved" + p."qcHold" + p."quarantined" + p."damaged" + p."expired" + p."returned") > 0
        AND ${whIn(Prisma.sql`p."warehouseId"`, ids)}`);
    return n(rows[0]?.n);
  }

  /** CNs received and transfers sent since `from` (today's activity card). */
  async docsSince(ids: 'ALL' | readonly string[], from: Date) {
    const rows = await this.db.$queryRaw<{ r: bigint; t: bigint }[]>(Prisma.sql`
      SELECT (SELECT COUNT(*) FROM "warehouse_receipts" WHERE "receivedAt" >= ${from} AND ${whIn(Prisma.sql`"warehouseId"`, ids)}) AS "r",
             (SELECT COUNT(*) FROM "warehouse_transfers" WHERE "dispatchedAt" >= ${from} AND ${whIn(Prisma.sql`"sourceWarehouseId"`, ids)}) AS "t"`);
    return { receipts: n(rows[0]?.r), transfers: n(rows[0]?.t) };
  }

  /** Warehouses holding any summary row (nightly loop). */
  async warehouses(): Promise<string[]> {
    const rows = await this.db.$queryRaw<
      { id: string }[]
    >`SELECT DISTINCT "warehouseId" AS "id" FROM "warehouse_stock_summary"`;
    return rows.map((r) => r.id);
  }
}
