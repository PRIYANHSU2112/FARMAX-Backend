import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

type Tx = Prisma.TransactionClient;

const NIL = '00000000-0000-0000-0000-000000000000';
/** At-rest sellable / unsellable units of a position. */
const GOOD = Prisma.sql`(p."qcHold" + p."available" + p."reserved" + p."picked" + p."packed")`;
const BAD = Prisma.sql`(p."quarantined" + p."damaged" + p."expired" + p."returned")`;
/** Stock value basis (D-74): selling price, else MRP. */
const PRICE = Prisma.sql`COALESCE(v."sellingPrice", v."mrp")`;
/** Statuses inside the warehouse (the engine's custody side). */
const INSIDE = Prisma.sql`('QC_HOLD','AVAILABLE','RESERVED','PICKED','PACKED','QUARANTINED','DAMAGED','EXPIRED','RETURNED')`;
/** An IST day (DATE expression) → its UTC start as timestamp(3). */
const istMidnight = (day: Prisma.Sql) => Prisma.sql`((${day})::timestamp - interval '330 minutes')`;

export interface PositionRisk {
  /** #52 SOR stock: flagged = damaged / quarantined / expired / returned, or near expiry / dead. */
  sorFlaggedUnits: number;
  sorFlaggedValue: string;
  sorUnsoldUnits: number;
  sorUnsoldValue: string;
  /** #54 ladder: T3 ≤ 30 d, T2 31–60 d, T1 61–90 d to expiry (sellable units). */
  t1Units: number;
  t1Value: string;
  t2Units: number;
  t2Value: string;
  t3Units: number;
  t3Value: string;
  /** #56 dead stock: no issue (and no receipt) for 60 days. */
  deadUnits: number;
  deadValue: string;
  deadSkus: number;
  /** #56 SOR received 180+ days ago, still in custody. */
  dueUnits: number;
  dueValue: string;
  dueSkus: number;
  /** Units without a selling price or MRP (counted, value 0). */
  unpricedUnits: number;
}

export interface SellBand {
  band: string;
  received: number;
  issued: number;
}

export interface WriteOffGroup {
  warehouseId: string;
  variantId: string;
  ownerType: string;
  fromStatus: string | null;
  units: number;
  events: number;
}

export interface VendorFactRow {
  vendorId: string;
  /** YYYY-MM */
  month: string;
  units: number;
  gmv: string;
}

export interface VendorFirstRow {
  vendorId: string;
  name: string;
  /** YYYY-MM of the first issue ever. */
  firstMonth: string;
  firstAt: Date;
  createdAt: Date;
}

/** D-76 stock metrics (farmX-matrix #13, #14–19, #50, #52–58): reads of the stock ledger + facts. */
export class StockMetricsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** One pass over the positions: consignment split, expiry ladder, dead and due-for-return stock. */
  async positions(today: string, now: Date): Promise<PositionRisk> {
    const dead = new Date(now.getTime() - 60 * 86_400_000);
    const due = new Date(now.getTime() - 180 * 86_400_000);
    const [r] = await this.db.$queryRaw<Record<string, number | string>[]>`
      WITH f AS (
        SELECT p."warehouseId", p."variantId", p."ownerType", p."receivedAt", ${GOOD} AS good, ${BAD} AS bad, ${PRICE} AS price,
          p."expiryDate" - ${today}::date AS left_days,
          GREATEST(s."lastIssuedAt", p."receivedAt") < ${dead} AS dead
        FROM "warehouse_stock_positions" p
        LEFT JOIN "warehouse_stock_summary" s ON s."warehouseId" = p."warehouseId" AND s."variantId" = p."variantId"
        LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
        WHERE ${GOOD} + ${BAD} > 0
      ), g AS (
        SELECT f.*, (f.dead OR COALESCE(f.left_days <= 90, false)) AS risky FROM f
      )
      SELECT
        COALESCE(SUM(CASE WHEN risky THEN good ELSE 0 END + bad) FILTER (WHERE "ownerType" = 'SOR'), 0)::int AS "sorFlaggedUnits",
        COALESCE(SUM((CASE WHEN risky THEN good ELSE 0 END + bad) * price) FILTER (WHERE "ownerType" = 'SOR'), 0)::text AS "sorFlaggedValue",
        COALESCE(SUM(CASE WHEN risky THEN 0 ELSE good END) FILTER (WHERE "ownerType" = 'SOR'), 0)::int AS "sorUnsoldUnits",
        COALESCE(SUM(CASE WHEN risky THEN 0 ELSE good END * price) FILTER (WHERE "ownerType" = 'SOR'), 0)::text AS "sorUnsoldValue",
        COALESCE(SUM(good) FILTER (WHERE left_days BETWEEN 61 AND 90), 0)::int AS "t1Units",
        COALESCE(SUM(good * price) FILTER (WHERE left_days BETWEEN 61 AND 90), 0)::text AS "t1Value",
        COALESCE(SUM(good) FILTER (WHERE left_days BETWEEN 31 AND 60), 0)::int AS "t2Units",
        COALESCE(SUM(good * price) FILTER (WHERE left_days BETWEEN 31 AND 60), 0)::text AS "t2Value",
        COALESCE(SUM(good) FILTER (WHERE left_days BETWEEN 0 AND 30), 0)::int AS "t3Units",
        COALESCE(SUM(good * price) FILTER (WHERE left_days BETWEEN 0 AND 30), 0)::text AS "t3Value",
        COALESCE(SUM(good) FILTER (WHERE dead), 0)::int AS "deadUnits",
        COALESCE(SUM(good * price) FILTER (WHERE dead), 0)::text AS "deadValue",
        count(DISTINCT "warehouseId"::text || "variantId"::text) FILTER (WHERE dead AND good > 0)::int AS "deadSkus",
        COALESCE(SUM(good + bad) FILTER (WHERE "ownerType" = 'SOR' AND "receivedAt" <= ${due}), 0)::int AS "dueUnits",
        COALESCE(SUM((good + bad) * price) FILTER (WHERE "ownerType" = 'SOR' AND "receivedAt" <= ${due}), 0)::text AS "dueValue",
        count(DISTINCT "warehouseId"::text || "variantId"::text) FILTER (WHERE "ownerType" = 'SOR' AND "receivedAt" <= ${due})::int AS "dueSkus",
        COALESCE(SUM(good + bad) FILTER (WHERE price IS NULL), 0)::int AS "unpricedUnits"
      FROM g`;
    return r as unknown as PositionRisk;
  }

  /** #52 sold slice: SOR units issued in the range and their value. */
  async sorIssued(gte: Date, lt: Date): Promise<{ units: number; value: string }> {
    const [r] = await this.db.$queryRaw<{ units: number; value: string }[]>`
      SELECT COALESCE(SUM(m."qty"), 0)::int AS "units", COALESCE(SUM(m."qty" * ${PRICE}), 0)::text AS "value"
      FROM "warehouse_stock_movements" m
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = m."variantId"
      WHERE m."type" = 'ISSUE' AND m."ownerType" = 'SOR' AND m."createdAt" >= ${gte} AND m."createdAt" < ${lt}`;
    return r ?? { units: 0, value: '0' };
  }

  /**
   * #53: SOR receipts of the last 365 days per (warehouse, batch), by age of the first receipt;
   * issued = SOR units of that batch issued there since (capped at received). Rejects excluded.
   */
  sellThrough(now: Date): Promise<SellBand[]> {
    const yearAgo = new Date(now.getTime() - 365 * 86_400_000);
    return this.db.$queryRaw<SellBand[]>`
      WITH r AS (
        SELECT m."warehouseId", m."batchId", SUM(m."qty") AS received, min(m."createdAt") AS first
        FROM "warehouse_stock_movements" m
        WHERE m."type" = 'RECEIPT' AND m."ownerType" = 'SOR' AND m."toStatus" <> 'QUARANTINED' AND m."createdAt" >= ${yearAgo}
        GROUP BY 1, 2
      ), i AS (
        SELECT r."warehouseId", r."batchId", SUM(m."qty") AS issued
        FROM r JOIN "warehouse_stock_movements" m ON m."batchId" = r."batchId" AND m."warehouseId" = r."warehouseId"
        WHERE m."type" = 'ISSUE' AND m."ownerType" = 'SOR' AND m."createdAt" >= r.first
        GROUP BY 1, 2
      ), x AS (
        SELECT r.received, LEAST(COALESCE(i.issued, 0), r.received) AS issued,
          floor(EXTRACT(EPOCH FROM (${now}::timestamp - r.first)) / 86400) AS age
        FROM r LEFT JOIN i ON i."warehouseId" = r."warehouseId" AND i."batchId" = r."batchId"
      )
      SELECT CASE WHEN age <= 30 THEN 'D0_30' WHEN age <= 60 THEN 'D31_60' WHEN age <= 90 THEN 'D61_90'
                  WHEN age <= 180 THEN 'D91_180' ELSE 'D181_PLUS' END AS "band",
        SUM(received)::int AS "received", SUM(issued)::int AS "issued"
      FROM x GROUP BY 1`;
  }

  /**
   * #55 K14 over batches whose 30-days-left day falls in [fromDay, toDay] (all their units are
   * finished): sold = issued while 90–30 days were left; left = other exits in that window;
   * remaining = units still in custody when 30 days were left. Platform-wide per batch.
   */
  async nearExpirySold(
    fromDay: string,
    toDay: string,
  ): Promise<{ sold: number; left: number; remaining: number }> {
    const [r] = await this.db.$queryRaw<{ sold: number; left: number; remaining: number }[]>`
      WITH b AS (
        SELECT "id", ${istMidnight(Prisma.sql`"expiryDate" - 90`)} AS t90, ${istMidnight(Prisma.sql`"expiryDate" - 30`)} AS t30
        FROM "warehouse_batches"
        WHERE "expiryDate" BETWEEN (${fromDay}::date + 30) AND (${toDay}::date + 30)
      ), m AS (
        SELECT b."id",
          COALESCE(SUM(m."qty") FILTER (WHERE m."type" = 'ISSUE' AND m."createdAt" >= b.t90 AND m."createdAt" < b.t30), 0) AS sold,
          COALESCE(SUM(m."qty") FILTER (WHERE m."createdAt" >= b.t90 AND m."createdAt" < b.t30
            AND m."type" NOT IN ('ISSUE','TRANSFER_OUT') AND m."fromStatus"::text IN ${INSIDE}
            AND (m."toStatus" IS NULL OR m."toStatus"::text NOT IN ${INSIDE})), 0) AS gone,
          COALESCE(SUM(CASE WHEN m."toStatus"::text IN ${INSIDE} THEN m."qty" ELSE 0 END
                     - CASE WHEN m."fromStatus"::text IN ${INSIDE} THEN m."qty" ELSE 0 END)
            FILTER (WHERE m."createdAt" < b.t30), 0) AS remaining
        FROM b JOIN "warehouse_stock_movements" m ON m."batchId" = b."id"
        GROUP BY b."id"
      )
      SELECT COALESCE(SUM(sold), 0)::int AS "sold", COALESCE(SUM(gone), 0)::int AS "left",
        COALESCE(SUM(GREATEST(remaining, 0)), 0)::int AS "remaining"
      FROM m`;
    return r ?? { sold: 0, left: 0, remaining: 0 };
  }

  /** #57: expired units written off in the range (every one counts: no discount ladder yet). */
  async expiryWriteOffs(gte: Date, lt: Date): Promise<{ units: number; value: string }> {
    const [r] = await this.db.$queryRaw<{ units: number; value: string }[]>`
      SELECT COALESCE(SUM(m."qty"), 0)::int AS "units", COALESCE(SUM(m."qty" * ${PRICE}), 0)::text AS "value"
      FROM "warehouse_stock_movements" m
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = m."variantId"
      WHERE m."toStatus" = 'WRITTEN_OFF' AND m."fromStatus" = 'EXPIRED' AND m."createdAt" >= ${gte} AND m."createdAt" < ${lt}`;
    return r ?? { units: 0, value: '0' };
  }

  /**
   * #50 K5: write-offs FarmX pays for. FARMX stock for any reason; SOR / JIT only when damaged
   * or lost in custody (count loss; transit loss is DAMAGED → WRITTEN_OFF). Receiving rejections (debit note) and expired SOR left out.
   */
  writeOffs(gte: Date, lt: Date): Promise<WriteOffGroup[]> {
    return this.db.$queryRaw<WriteOffGroup[]>`
      SELECT m."warehouseId", m."variantId", m."ownerType"::text AS "ownerType", m."fromStatus"::text AS "fromStatus",
        SUM(m."qty")::int AS "units", count(*)::int AS "events"
      FROM "warehouse_stock_movements" m
      WHERE m."toStatus" = 'WRITTEN_OFF' AND m."createdAt" >= ${gte} AND m."createdAt" < ${lt}
        AND m."refType" <> 'DSP'
        -- D-84: booked when the return was decided (vendor-service reports that amount)
        AND m."ownerType" <> 'LOSS_BOOKED'
        AND (m."ownerType" = 'FARMX'
          OR (m."fromStatus" IS DISTINCT FROM 'EXPIRED' AND (m."fromStatus" = 'DAMAGED' OR m."type" = 'ADJUSTMENT')))
      GROUP BY 1, 2, 3, 4`;
  }

  // ── #58 stock-outs ──

  /** A SKU with stock movement at the node in the last 90 days and nothing available. */
  private stockoutRows(now: Date) {
    const since = new Date(now.getTime() - 90 * 86_400_000);
    return Prisma.sql`
      SELECT s."warehouseId", s."variantId"
      FROM "warehouse_stock_summary" s
      JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId" AND v."isActive"
      WHERE s."available" = 0 AND s."lastMovementAt" >= ${since}`;
  }

  async snapshotStockouts(tx: Tx, day: string, now: Date): Promise<number> {
    return tx.$executeRaw`
      INSERT INTO "warehouse_stockout_days" ("day", "warehouseId", "variantId")
      SELECT ${day}::date, x."warehouseId", x."variantId" FROM (${this.stockoutRows(now)}) x
      ON CONFLICT DO NOTHING`;
  }

  stockouts(
    fromDay: string,
    toDay: string,
  ): Promise<{ warehouseId: string; skuDays: number; skus: number }[]> {
    return this.db.$queryRaw<{ warehouseId: string; skuDays: number; skus: number }[]>`
      SELECT "warehouseId", count(*)::int AS "skuDays", count(DISTINCT "variantId")::int AS "skus"
      FROM "warehouse_stockout_days"
      WHERE "day" BETWEEN ${fromDay}::date AND ${toDay}::date
      GROUP BY 1`;
  }

  stockoutsNow(now: Date): Promise<{ warehouseId: string; skus: number }[]> {
    return this.db.$queryRaw<{ warehouseId: string; skus: number }[]>`
      SELECT x."warehouseId", count(*)::int AS "skus" FROM (${this.stockoutRows(now)}) x GROUP BY 1`;
  }

  // ── vendors (#14–19) ──

  async vendorFactsEmpty(): Promise<boolean> {
    const [r] = await this.db.$queryRaw<{ any: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM "warehouse_vendor_month_facts") AS "any"`;
    return r?.any !== true;
  }

  /** Replace the facts from `fromMonth` on with the issued rows (batch → vendor). */
  async rebuildVendorFacts(
    tx: Tx,
    fromMonth: string,
    rows: readonly { batchId: string; month: string; units: number; gmv: string; firstAt: Date }[],
  ): Promise<number> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('warehouse-vendor-month-facts'))`;
    await tx.$executeRaw`DELETE FROM "warehouse_vendor_month_facts" WHERE "month" >= ${fromMonth}::date`;
    if (rows.length === 0) return 0;
    return tx.$executeRaw`
      INSERT INTO "warehouse_vendor_month_facts" ("vendorId", "month", "units", "gmv", "firstAt")
      SELECT b."vendorId", x."month", SUM(x."units")::int, SUM(x."gmv"), min(x."firstAt")
      FROM unnest(${rows.map((r) => r.batchId)}::uuid[], ${rows.map((r) => r.month)}::date[],
                  ${rows.map((r) => r.units)}::int[], ${rows.map((r) => r.gmv)}::numeric[],
                  ${rows.map((r) => r.firstAt.toISOString())}::timestamp[])
        AS x("batchId", "month", "units", "gmv", "firstAt")
      JOIN "warehouse_batches" b ON b."id" = x."batchId" AND b."vendorId" IS NOT NULL
      GROUP BY 1, 2`;
  }

  vendorFacts(fromMonth: string): Promise<VendorFactRow[]> {
    return this.db.$queryRaw<VendorFactRow[]>`
      SELECT "vendorId", to_char("month", 'YYYY-MM') AS "month", "units", "gmv"::text AS "gmv"
      FROM "warehouse_vendor_month_facts" WHERE "month" >= ${fromMonth}::date`;
  }

  vendorFirsts(): Promise<VendorFirstRow[]> {
    return this.db.$queryRaw<VendorFirstRow[]>`
      SELECT f."vendorId", v."name", to_char(min(f."month"), 'YYYY-MM') AS "firstMonth", min(f."firstAt") AS "firstAt", v."createdAt"
      FROM "warehouse_vendor_month_facts" f
      JOIN "warehouse_vendors" v ON v."id" = f."vendorId"
      GROUP BY f."vendorId", v."name", v."createdAt"`;
  }

  // ── #13 market depth ──

  /** In-stock (available > 0) active SKUs per node × root category. */
  inStock(): Promise<{ warehouseId: string; rootCategoryId: string; variantIds: string[] }[]> {
    return this.db.$queryRaw<
      { warehouseId: string; rootCategoryId: string; variantIds: string[] }[]
    >`
      SELECT s."warehouseId", COALESCE(v."rootCategoryId", ${NIL}::uuid)::text AS "rootCategoryId",
        array_agg(s."variantId"::text) AS "variantIds"
      FROM "warehouse_stock_summary" s
      JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId" AND v."isActive"
      WHERE s."available" > 0
      GROUP BY 1, 2`;
  }

  /** Root categories with at least one active SKU. */
  async rootCategories(): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT "rootCategoryId"::text AS "id" FROM "warehouse_variant_projection"
      WHERE "isActive" AND "rootCategoryId" IS NOT NULL`;
    return rows.map((r) => r.id);
  }
}
