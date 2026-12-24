import { withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';
import type { WarehouseScope } from '../../middleware/access.js';
import { SOR_ALERT_BEFORE, SOR_MAX_DAYS, SOR_RETURN_BEFORE } from './stock.rules.js';

/** Totals of the 9 status columns (+ near expiry / unknown expiry on the summary). */
export interface Totals {
  qcHold: number;
  available: number;
  reserved: number;
  picked: number;
  packed: number;
  quarantined: number;
  damaged: number;
  expired: number;
  returned: number;
  nearExpiry: number;
  expiryUnknown: number;
}

const SUM_COLS = Prisma.raw(
  `COALESCE(sum("qcHold"),0)::int AS "qcHold", COALESCE(sum("available"),0)::int AS "available",
   COALESCE(sum("reserved"),0)::int AS "reserved", COALESCE(sum("picked"),0)::int AS "picked",
   COALESCE(sum("packed"),0)::int AS "packed", COALESCE(sum("quarantined"),0)::int AS "quarantined",
   COALESCE(sum("damaged"),0)::int AS "damaged", COALESCE(sum("expired"),0)::int AS "expired",
   COALESCE(sum("returned"),0)::int AS "returned"`,
);
const COLS9 = [
  'qcHold',
  'available',
  'reserved',
  'picked',
  'packed',
  'quarantined',
  'damaged',
  'expired',
  'returned',
];
const PHYS = `(${COLS9.map((c) => `"${c}"`).join('+')})`;
/** Physical on-hand expression for a table alias: (p."qcHold"+p."available"+…). */
/** Unit value: selling price, else MRP (D-74 decision 2); needs projection alias `v`. */
const PRICE = 'COALESCE(v."sellingPrice", v."mrp", 0)';
/** D-77 W19.01: key of the "FarmX Central" row (stock with no supplier on record). */
export const NO_VENDOR = '00000000-0000-0000-0000-000000000000';
const phys = (alias: string): string => `(${COLS9.map((c) => `${alias}."${c}"`).join('+')})`;

const EMPTY: Totals = {
  qcHold: 0,
  available: 0,
  reserved: 0,
  picked: 0,
  packed: 0,
  quarantined: 0,
  damaged: 0,
  expired: 0,
  returned: 0,
  nearExpiry: 0,
  expiryUnknown: 0,
};

/** `AND <col> IN scope` (+ optional single warehouse). */
export const inScope = (col: string, scope: WarehouseScope, warehouseId?: string): Prisma.Sql => {
  const c = Prisma.raw(col);
  if (warehouseId !== undefined) return Prisma.sql`AND ${c} = ${warehouseId}::uuid`;
  if (scope === 'ALL') return Prisma.empty;
  return Prisma.sql`AND ${c} = ANY(${[...scope]}::uuid[])`;
};

/** Keyset helper: `AND (a, b) > (x, y)` (or `<` for DESC). */
const after = (cols: string, values: readonly unknown[] | null, desc = false): Prisma.Sql =>
  values === null
    ? Prisma.empty
    : Prisma.sql`AND (${Prisma.raw(cols)}) ${Prisma.raw(desc ? '<' : '>')} (${Prisma.join(
        values.map((v) => Prisma.sql`${v}`),
      )})`;

export interface RecordFilter {
  q?: string;
  brandId?: string;
  categoryId?: string;
  vendorId?: string;
  batchNo?: string;
  zoneId?: string;
  velocityClass?: string;
  binIds?: readonly string[];
  expiry?: 'expired' | '30d' | '90d' | 'later' | 'unknown';
  status?: string;
  minAvailable?: number;
  maxAvailable?: number;
  dateType?: 'receipt' | 'expiry' | 'mfg';
  from?: string;
  to?: string;
  variantId?: string;
  batchId?: string;
  ownerType?: string;
  sort?: 'expiry' | 'available' | 'onHand' | 'received';
}

const STATUS_COL: Record<string, string> = {
  QC_HOLD: '"qcHold"',
  AVAILABLE: '"available"',
  RESERVED: '"reserved"',
  PICKED: '"picked"',
  PACKED: '"packed"',
  QUARANTINED: '"quarantined"',
  DAMAGED: '"damaged"',
  EXPIRED: '"expired"',
  RETURNED: '"returned"',
};

/** Read-only queries behind the W4 screens (D-57a Phase 2). Only stock tables are touched. */
export class StockReadRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  // ── totals ──

  totals(scope: WarehouseScope, o: { warehouseId?: string; variantId?: string } = {}) {
    return withPrismaErrors(async () => {
      const rows = await this.db.$queryRaw<Totals[]>`
        SELECT ${SUM_COLS}, COALESCE(sum("nearExpiry"),0)::int AS "nearExpiry",
          COALESCE(sum("expiryUnknown"),0)::int AS "expiryUnknown"
        FROM "warehouse_stock_summary" WHERE true ${inScope('"warehouseId"', scope, o.warehouseId)}
        ${o.variantId === undefined ? Prisma.empty : Prisma.sql`AND "variantId" = ${o.variantId}::uuid`}`;
      return rows[0] ?? EMPTY;
    });
  }

  // ── D-78 batch list / KPIs (N09, N10, C24) ──

  /**
   * One row per batch with stock in scope. shortcut: aggregates the scope's positions on every page;
   * move to a per-batch summary if a warehouse passes ~50,000 live positions.
   */
  private batchSet(scope: WarehouseScope, f: BatchListFilter): Prisma.Sql {
    const P = Prisma.raw(phys('p'));
    const zone =
      f.zoneId === undefined
        ? Prisma.empty
        : Prisma.sql`AND p."binId" IN (SELECT z."id" FROM "warehouse_bins" z WHERE z."zoneId" = ${f.zoneId}::uuid)`;
    const coa = {
      VALID: 'VALID',
      EXPIRED: 'EXPIRED',
      PENDING: 'SAMPLE_REFERENCE',
      NONE: 'NONE',
      REJECTED: 'REJECTED',
    } as const;
    const expiry =
      f.expiry === undefined
        ? Prisma.empty
        : f.expiry === 'EXPIRED'
          ? Prisma.sql`AND b."expiryDate" < CURRENT_DATE`
          : Prisma.sql`AND b."expiryDate" >= CURRENT_DATE AND b."expiryDate" <= CURRENT_DATE + ${Number(f.expiry)}::int`;
    const q = f.q === undefined ? undefined : `%${f.q.toLowerCase()}%`;
    return Prisma.sql`
      FROM (
        SELECT p."batchId", sum(${P})::int AS "onHand", count(DISTINCT p."binId")::int AS "binCount",
          (array_agg(p."binId" ORDER BY ${P} DESC) FILTER (WHERE p."binId" IS NOT NULL))[1] AS "primaryBinId",
          mode() WITHIN GROUP (ORDER BY p."ownerType"::text) AS "ownerType"
        FROM "warehouse_stock_positions" p
        WHERE ${P} > 0 ${inScope('p."warehouseId"', scope, f.warehouseId)} ${zone}
        GROUP BY p."batchId"
      ) x
      JOIN "warehouse_batches" b ON b."id" = x."batchId"
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = b."variantId"
      WHERE true
        ${q === undefined ? Prisma.empty : Prisma.sql`AND (lower(b."batchNo") LIKE ${q} OR v."searchText" ILIKE ${q})`}
        ${f.manufacturer === undefined ? Prisma.empty : Prisma.sql`AND v."manufacturerName" ILIKE ${`%${f.manufacturer}%`}`}
        ${f.coaStatus === undefined ? Prisma.empty : Prisma.sql`AND b."certificateStatus"::text = ${coa[f.coaStatus]}`}
        ${expiry}`;
  }

  batchList(scope: WarehouseScope, f: BatchListFilter, limit: number, offset: number) {
    return withPrismaErrors(
      () => this.db.$queryRaw<BatchListRow[]>`
        SELECT b."id"::text AS "batchId", b."batchNo", b."variantId"::text AS "variantId", b."mfgDate", b."expiryDate",
          b."certificateStatus"::text AS "certificateStatus", b."coaRef", v."sku", v."name", v."manufacturerName", v."packLabel",
          x."onHand", x."binCount", x."primaryBinId"::text AS "primaryBinId", x."ownerType"
        ${this.batchSet(scope, f)}
        ORDER BY b."expiryDate" ASC NULLS LAST, b."id"
        LIMIT ${limit} OFFSET ${offset}`,
    );
  }

  /** Batches, units and compliance figures of the same set (N10; traceable = batch number from a receipt with a known expiry). */
  async batchFigures(scope: WarehouseScope, f: BatchListFilter) {
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<
        {
          batches: number;
          units: number;
          nearExpiry30d: number;
          coaValid: number;
          traceableUnits: number;
        }[]
      >`
        SELECT count(*)::int AS "batches", COALESCE(sum(x."onHand"), 0)::int AS "units",
          count(*) FILTER (WHERE b."expiryDate" >= CURRENT_DATE AND b."expiryDate" <= CURRENT_DATE + 30)::int AS "nearExpiry30d",
          count(*) FILTER (WHERE b."certificateStatus"::text = 'VALID')::int AS "coaValid",
          COALESCE(sum(x."onHand") FILTER (WHERE NOT b."isOpening" AND b."expiryDate" IS NOT NULL), 0)::int AS "traceableUnits"
        ${this.batchSet(scope, f)}`,
    );
    return rows[0] ?? { batches: 0, units: 0, nearExpiry30d: 0, coaValid: 0, traceableUnits: 0 };
  }

  // ── D-78 N15 reorder rules list ──

  private ruleSet(
    scope: WarehouseScope,
    f: { warehouseId?: string; q?: string; state?: string },
  ): Prisma.Sql {
    return Prisma.sql`
      FROM (
        SELECT t."warehouseId"::text AS "warehouseId", t."variantId"::text AS "variantId", v."sku", v."name", v."packLabel",
          t."reorderLevel", t."safetyStock", t."targetStock", COALESCE(s."available", 0) AS "available",
          COALESCE(ib.qty, 0)::int AS "inbound", vv."vendorId"::text AS "vendorId", vn."name" AS "vendorName", vv."leadTimeDays",
          GREATEST(CASE WHEN t."targetStock" > 0 THEN t."targetStock" ELSE t."reorderLevel" END - COALESCE(s."available", 0) - COALESCE(ib.qty, 0), 0)::int AS "recommendedQty",
          CASE WHEN COALESCE(s."available", 0) <= t."reorderLevel" AND (t."reorderLevel" > 0 OR t."targetStock" > 0) THEN 'REFILL_NEEDED' ELSE 'WITHIN_LIMITS' END AS "state"
        FROM "warehouse_stock_thresholds" t
        JOIN "warehouse_variant_projection" v ON v."variantId" = t."variantId"
        LEFT JOIN "warehouse_stock_summary" s ON s."warehouseId" = t."warehouseId" AND s."variantId" = t."variantId"
        LEFT JOIN LATERAL (
          SELECT "vendorId", "leadTimeDays" FROM "warehouse_vendor_variants" x WHERE x."variantId" = t."variantId" ORDER BY x."isPreferred" DESC LIMIT 1
        ) vv ON true
        LEFT JOIN "warehouse_vendors" vn ON vn."id" = vv."vendorId"
        LEFT JOIN LATERAL (
          SELECT sum(GREATEST(COALESCE(l."approvedQty", l."requestedQty") - l."receivedQty", 0))::int AS qty
          FROM "warehouse_restock_lines" l JOIN "warehouse_restock_requests" r ON r."id" = l."requestId"
          WHERE r."destWarehouseId" = t."warehouseId" AND l."variantId" = t."variantId" AND r."status" IN ('APPROVED','IN_TRANSIT','PARTIALLY_RECEIVED')
        ) ib ON true
        WHERE v."isActive" ${inScope('t."warehouseId"', scope, f.warehouseId)}
        ${f.q === undefined ? Prisma.empty : Prisma.sql`AND v."searchText" ILIKE ${`%${f.q.toLowerCase()}%`}`}
      ) a
      WHERE true ${f.state === undefined ? Prisma.empty : Prisma.sql`AND a."state" = ${f.state}`}`;
  }

  rules(
    scope: WarehouseScope,
    f: { warehouseId?: string; q?: string; state?: string },
    limit: number,
    offset: number,
  ) {
    return withPrismaErrors(
      () => this.db.$queryRaw<RuleRow[]>`SELECT * ${this.ruleSet(scope, f)}
        ORDER BY a."state", a."available", a."warehouseId", a."variantId" LIMIT ${limit} OFFSET ${offset}`,
    );
  }

  async rulesCount(
    scope: WarehouseScope,
    f: { warehouseId?: string; q?: string; state?: string },
  ): Promise<number> {
    const rows = await withPrismaErrors(
      () =>
        this.db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS "n" ${this.ruleSet(scope, f)}`,
    );
    return rows[0]?.n ?? 0;
  }

  // ── D-78 N13 physical vs accounting mismatches ──

  /** Per SKU (summed over the scope): physical stock and the units not yet on the books. */
  mismatchRows(scope: WarehouseScope, warehouseId?: string) {
    const P = Prisma.raw(phys('s'));
    return withPrismaErrors(
      () => this.db.$queryRaw<MismatchRow[]>`
        SELECT s."variantId"::text AS "variantId", v."sku", v."name", v."rootCategoryId"::text AS "rootCategoryId",
          sum(${P})::int AS "physical", sum(s."pendingGrnQty" + s."rejectedUnpostedQty")::int AS "difference",
          COALESCE(max(${Prisma.raw(PRICE)}), 0)::float8 AS "price"
        FROM "warehouse_stock_summary" s
        LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId"
        WHERE true ${inScope('s."warehouseId"', scope, warehouseId)}
        GROUP BY s."variantId", v."sku", v."name", v."rootCategoryId"
        HAVING sum(${P}) > 0 OR sum(s."pendingGrnQty" + s."rejectedUnpostedQty") > 0`,
    );
  }

  /** Totals of one batch (positions; optionally one warehouse). */
  batchTotals(batchId: string, scope: WarehouseScope, warehouseId?: string) {
    return withPrismaErrors(async () => {
      const rows = await this.db.$queryRaw<Totals[]>`
        SELECT ${SUM_COLS}, 0 AS "nearExpiry", 0 AS "expiryUnknown"
        FROM "warehouse_stock_positions" WHERE "batchId" = ${batchId}::uuid
        ${inScope('"warehouseId"', scope, warehouseId)}`;
      return rows[0] ?? EMPTY;
    });
  }

  /** Per warehouse totals (overview table, product "Stock by warehouse", node distribution). */
  byWarehouse(scope: WarehouseScope, variantId?: string) {
    return this.db.$queryRaw<(Totals & { warehouseId: string })[]>`
      SELECT "warehouseId", ${SUM_COLS}, COALESCE(sum("nearExpiry"),0)::int AS "nearExpiry",
        COALESCE(sum("expiryUnknown"),0)::int AS "expiryUnknown"
      FROM "warehouse_stock_summary" WHERE true ${inScope('"warehouseId"', scope)}
      ${variantId === undefined ? Prisma.empty : Prisma.sql`AND "variantId" = ${variantId}::uuid`}
      GROUP BY "warehouseId" ORDER BY sum(${Prisma.raw(PHYS)}) DESC`;
  }

  /** Physical / available / reserved by root category (landing, ATP tabs, matrix). */
  byCategory(scope: WarehouseScope, warehouseId?: string) {
    return this.db.$queryRaw<
      {
        rootCategoryId: string | null;
        warehouseId: string;
        skus: number;
        physical: number;
        available: number;
        reserved: number;
      }[]
    >`
      SELECT v."rootCategoryId", s."warehouseId", count(*)::int AS skus,
        sum(${Prisma.raw(phys('s'))})::int AS physical,
        sum(s."available")::int AS available,
        sum(s."reserved" + s."picked" + s."packed")::int AS reserved
      FROM "warehouse_stock_summary" s
      JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId"
      WHERE true ${inScope('s."warehouseId"', scope, warehouseId)}
      GROUP BY v."rootCategoryId", s."warehouseId"`;
  }

  /** Bins holding stock of each root category (location text "Racks B01–B08 Dry Zone"). */
  categoryBins(scope: WarehouseScope, warehouseId?: string) {
    return this.db.$queryRaw<{ rootCategoryId: string | null; binId: string; qty: number }[]>`
      SELECT v."rootCategoryId", p."binId", sum(${Prisma.raw(phys('p'))})::int AS qty
      FROM "warehouse_stock_positions" p
      JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
      WHERE p."binId" IS NOT NULL ${inScope('p."warehouseId"', scope, warehouseId)}
      GROUP BY v."rootCategoryId", p."binId" HAVING sum(${Prisma.raw(phys('p'))}) > 0`;
  }

  /** Most issued SKU in the last `days` (landing "Top Mover"). */
  async topMover(scope: WarehouseScope, days: number, warehouseId?: string) {
    const rows = await this.db.$queryRaw<{ variantId: string; units: number }[]>`
      SELECT "variantId", sum("qty")::int AS units FROM "warehouse_stock_movements"
      WHERE "type" = 'ISSUE' AND "createdAt" > now() - make_interval(days => ${days}::int)
      ${inScope('"warehouseId"', scope, warehouseId)}
      GROUP BY "variantId" ORDER BY units DESC LIMIT 1`;
    return rows[0] ?? null;
  }

  // ── product list (one row per SKU) ──

  products(
    scope: WarehouseScope,
    f: {
      q?: string;
      categoryId?: string;
      brandId?: string;
      vendorId?: string;
      stockState?: string;
      warehouseId?: string;
      sort?: string;
      velocityClass?: string;
      ownerType?: string;
    },
    page: { limit: number; offset: number | null; after: readonly unknown[] | null },
  ) {
    const sortCol =
      f.sort === 'available' ? 'g."available"' : f.sort === 'onHand' ? 'g."physical"' : 'g."name"';
    const desc = f.sort === 'available' || f.sort === 'onHand';
    return this.db.$queryRaw<
      {
        variantId: string;
        sku: string;
        name: string;
        brandName: string | null;
        brandId: string;
        rootCategoryId: string | null;
        packLabel: string;
        imageUrl: string | null;
        physical: number;
        available: number;
        reserved: number;
        qcHold: number;
        blocked: number;
        reorderLevel: number;
        targetStock: number;
        warehouses: number;
        value: string;
        accounting: number;
        issued30d: number;
        velocityClass: string | null;
      }[]
    >`
      SELECT * FROM (
        SELECT v."variantId", v."sku", v."name", v."brandName", v."brandId", v."rootCategoryId",
          v."packLabel", v."imageUrl",
          sum(${Prisma.raw(phys('s'))} - s."pendingGrnQty" - s."rejectedUnpostedQty")::int AS accounting,
          sum(s."issued30d")::int AS "issued30d",
          -- the fastest class the SKU has in any warehouse of the scope
          (array_agg(s."velocityClass" ORDER BY array_position(ARRAY['FAST','MODERATE','SLOW','DEAD'], s."velocityClass"::text))
            FILTER (WHERE s."velocityClass" IS NOT NULL))[1] AS "velocityClass",
          sum(${Prisma.raw(phys('s'))})::int AS physical,
          sum(s."available")::int AS available,
          sum(s."reserved" + s."picked" + s."packed")::int AS reserved,
          sum(s."qcHold")::int AS "qcHold",
          sum(s."damaged" + s."quarantined" + s."expired")::int AS blocked,
          COALESCE(sum(t."reorderLevel"),0)::int AS "reorderLevel",
          COALESCE(sum(t."targetStock"),0)::int AS "targetStock",
          count(DISTINCT s."warehouseId")::int AS warehouses,
          COALESCE(sum(${Prisma.raw(phys('s'))} * ${Prisma.raw(PRICE)}), 0)::text AS value
        FROM "warehouse_stock_summary" s
        JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId"
        LEFT JOIN "warehouse_stock_thresholds" t
          ON t."warehouseId" = s."warehouseId" AND t."variantId" = s."variantId"
        WHERE true ${inScope('s."warehouseId"', scope, f.warehouseId)}
        ${f.q === undefined ? Prisma.empty : Prisma.sql`AND v."searchText" ILIKE ${`%${f.q.toLowerCase()}%`}`}
        ${f.categoryId === undefined ? Prisma.empty : Prisma.sql`AND ${f.categoryId}::uuid = ANY(v."categoryPath")`}
        ${f.brandId === undefined ? Prisma.empty : Prisma.sql`AND v."brandId" = ${f.brandId}::uuid`}
        ${f.vendorId === undefined ? Prisma.empty : Prisma.sql`AND EXISTS (SELECT 1 FROM "warehouse_vendor_variants" vv WHERE vv."variantId" = v."variantId" AND vv."vendorId" = ${f.vendorId}::uuid)`}
        ${f.ownerType === undefined ? Prisma.empty : Prisma.sql`AND EXISTS (SELECT 1 FROM "warehouse_stock_positions" o WHERE o."warehouseId" = s."warehouseId" AND o."variantId" = s."variantId" AND o."ownerType"::text = ${f.ownerType} AND ${Prisma.raw(phys('o'))} > 0)`}
        GROUP BY v."variantId"
      ) g
      WHERE true
      ${f.velocityClass === undefined ? Prisma.empty : Prisma.sql`AND g."velocityClass" = ${f.velocityClass}`}
      ${f.stockState === 'out' ? Prisma.sql`AND g."available" = 0` : Prisma.empty}
      ${f.stockState === 'low' ? Prisma.sql`AND g."available" > 0 AND g."available" <= g."reorderLevel"` : Prisma.empty}
      ${f.stockState === 'ok' ? Prisma.sql`AND g."available" > g."reorderLevel"` : Prisma.empty}
      ${after(`${sortCol}, g."variantId"`, page.after, desc)}
      ORDER BY ${Prisma.raw(sortCol)} ${Prisma.raw(desc ? 'DESC' : 'ASC')}, g."variantId" ${Prisma.raw(desc ? 'DESC' : 'ASC')}
      LIMIT ${page.limit + 1} ${page.offset === null ? Prisma.empty : Prisma.sql`OFFSET ${page.offset}`}`;
  }

  // ── stock records (All Stock: warehouse × batch × bin × owner) ──

  private recordWhere(scope: WarehouseScope, f: RecordFilter, warehouseId?: string): Prisma.Sql {
    const today = Prisma.sql`(now() AT TIME ZONE 'Asia/Kolkata')::date`;
    const dateCol =
      f.dateType === 'expiry'
        ? 'p."expiryDate"'
        : f.dateType === 'mfg'
          ? 'b."mfgDate"'
          : 'p."receivedAt"';
    return Prisma.sql`
      WHERE ${Prisma.raw(phys('p'))} > 0
      ${inScope('p."warehouseId"', scope, warehouseId)}
      ${f.variantId === undefined ? Prisma.empty : Prisma.sql`AND p."variantId" = ${f.variantId}::uuid`}
      ${f.zoneId === undefined ? Prisma.empty : Prisma.sql`AND p."binId" IN (SELECT z."id" FROM "warehouse_bins" z WHERE z."zoneId" = ${f.zoneId}::uuid)`}
      ${f.velocityClass === undefined ? Prisma.empty : Prisma.sql`AND EXISTS (SELECT 1 FROM "warehouse_stock_summary" s WHERE s."warehouseId" = p."warehouseId" AND s."variantId" = p."variantId" AND s."velocityClass" = ${f.velocityClass})`}
      ${f.batchId === undefined ? Prisma.empty : Prisma.sql`AND p."batchId" = ${f.batchId}::uuid`}
      ${f.ownerType === undefined ? Prisma.empty : Prisma.sql`AND p."ownerType" = ${f.ownerType}::"WmsOwnerType"`}
      ${f.q === undefined ? Prisma.empty : Prisma.sql`AND (v."searchText" ILIKE ${`%${f.q.toLowerCase()}%`} OR lower(b."batchNo") LIKE ${`%${f.q.toLowerCase()}%`} ${f.binIds !== undefined && f.binIds.length > 0 ? Prisma.sql`OR p."binId" = ANY(${[...f.binIds]}::uuid[])` : Prisma.empty})`}
      ${f.q === undefined && f.binIds !== undefined ? Prisma.sql`AND p."binId" = ANY(${[...f.binIds]}::uuid[])` : Prisma.empty}
      ${f.brandId === undefined ? Prisma.empty : Prisma.sql`AND v."brandId" = ${f.brandId}::uuid`}
      ${f.categoryId === undefined ? Prisma.empty : Prisma.sql`AND ${f.categoryId}::uuid = ANY(v."categoryPath")`}
      ${f.vendorId === undefined ? Prisma.empty : Prisma.sql`AND (p."vendorId" = ${f.vendorId}::uuid OR b."vendorId" = ${f.vendorId}::uuid)`}
      ${f.batchNo === undefined ? Prisma.empty : Prisma.sql`AND b."batchNo" ILIKE ${`%${f.batchNo}%`}`}
      ${f.status === undefined || STATUS_COL[f.status] === undefined ? Prisma.empty : Prisma.sql`AND p.${Prisma.raw(STATUS_COL[f.status] ?? '')} > 0`}
      ${f.minAvailable === undefined ? Prisma.empty : Prisma.sql`AND p."available" >= ${f.minAvailable}`}
      ${f.maxAvailable === undefined ? Prisma.empty : Prisma.sql`AND p."available" <= ${f.maxAvailable}`}
      ${f.expiry === 'expired' ? Prisma.sql`AND p."expiryDate" < ${today}` : Prisma.empty}
      ${f.expiry === '30d' ? Prisma.sql`AND p."expiryDate" >= ${today} AND p."expiryDate" < ${today} + 30` : Prisma.empty}
      ${f.expiry === '90d' ? Prisma.sql`AND p."expiryDate" >= ${today} AND p."expiryDate" < ${today} + 90` : Prisma.empty}
      ${f.expiry === 'later' ? Prisma.sql`AND p."expiryDate" >= ${today} + 90` : Prisma.empty}
      ${f.expiry === 'unknown' ? Prisma.sql`AND p."expiryDate" IS NULL` : Prisma.empty}
      ${f.from === undefined ? Prisma.empty : Prisma.sql`AND ${Prisma.raw(dateCol)} >= ${f.from}::date`}
      ${f.to === undefined ? Prisma.empty : Prisma.sql`AND ${Prisma.raw(dateCol)} < ${f.to}::date + 1`}`;
  }

  records(
    scope: WarehouseScope,
    f: RecordFilter & { warehouseId?: string },
    page: { limit: number; offset: number | null; after: readonly unknown[] | null },
  ) {
    const sort =
      f.sort === 'available'
        ? { col: 'p."available"', desc: true }
        : f.sort === 'onHand'
          ? { col: phys('p'), desc: true }
          : f.sort === 'received'
            ? { col: 'p."receivedAt"', desc: true }
            : { col: `COALESCE(p."expiryDate", '9999-12-31'::date)`, desc: false };
    return withPrismaErrors(
      () =>
        this.db.$queryRaw<RecordRow[]>`
        SELECT p."id" AS "positionId", p."warehouseId", p."variantId", p."batchId", p."binId",
          p."ownerType", p."vendorId", p."expiryDate", p."receivedAt", p."reviewFields",
          ${Prisma.raw(phys('p'))}::int AS "onHand",
          p."available", (p."reserved" + p."picked" + p."packed")::int AS reserved,
          p."qcHold", p."quarantined", p."damaged", p."expired", p."returned",
          b."batchNo", b."mfgDate", b."vendorId" AS "batchVendorId", b."isOpening",
          v."sku", v."name", v."brandName", v."packLabel", v."imageUrl",
          ${Prisma.raw(sort.col)} AS "sortKey"
        FROM "warehouse_stock_positions" p
        JOIN "warehouse_batches" b ON b."id" = p."batchId"
        JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
        ${this.recordWhere(scope, f, f.warehouseId)}
        ${after(`${sort.col}, p."id"`, page.after, sort.desc)}
        ORDER BY ${Prisma.raw(sort.col)} ${Prisma.raw(sort.desc ? 'DESC' : 'ASC')}, p."id" ${Prisma.raw(sort.desc ? 'DESC' : 'ASC')}
        LIMIT ${page.limit + 1} ${page.offset === null ? Prisma.empty : Prisma.sql`OFFSET ${page.offset}`}`,
    );
  }

  /** D-78 C02: movement class per warehouse × SKU, and the newest GRN per warehouse × batch. */
  async recordFacts(rows: readonly { warehouseId: string; variantId: string; batchId: string }[]) {
    if (rows.length === 0)
      return { velocity: new Map<string, string | null>(), grn: new Map<string, string>() };
    const whs = [...new Set(rows.map((r) => r.warehouseId))];
    const variants = [...new Set(rows.map((r) => r.variantId))];
    const batches = [...new Set(rows.map((r) => r.batchId))];
    const [classes, grns] = await Promise.all([
      this.db.$queryRaw<{ warehouseId: string; variantId: string; velocityClass: string | null }[]>`
        SELECT "warehouseId"::text AS "warehouseId", "variantId"::text AS "variantId", "velocityClass" FROM "warehouse_stock_summary"
        WHERE "warehouseId" = ANY(${whs}::uuid[]) AND "variantId" = ANY(${variants}::uuid[])`,
      this.db.$queryRaw<{ warehouseId: string; batchId: string; grnNo: string }[]>`
        SELECT DISTINCT ON (r."warehouseId", l."batchId") r."warehouseId"::text AS "warehouseId", l."batchId"::text AS "batchId", r."grnNo"
        FROM "warehouse_receipt_lines" l JOIN "warehouse_receipts" r ON r."id" = l."receiptId"
        WHERE l."batchId" = ANY(${batches}::uuid[]) AND r."warehouseId" = ANY(${whs}::uuid[]) AND r."grnNo" IS NOT NULL
        ORDER BY r."warehouseId", l."batchId", r."receivedAt" DESC`,
    ]);
    return {
      velocity: new Map(classes.map((c) => [`${c.warehouseId}:${c.variantId}`, c.velocityClass])),
      grn: new Map(grns.map((g) => [`${g.warehouseId}:${g.batchId}`, g.grnNo])),
    };
  }

  async recordsCount(scope: WarehouseScope, f: RecordFilter & { warehouseId?: string }) {
    const rows = await this.db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM (
        SELECT 1 FROM "warehouse_stock_positions" p
        JOIN "warehouse_batches" b ON b."id" = p."batchId"
        JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
        ${this.recordWhere(scope, f, f.warehouseId)} LIMIT 10001) x`;
    return rows[0]?.n ?? 0;
  }

  /** Grouped by (warehouse, batch) for product "Batches" and batch headers. */
  batchesOfVariant(variantId: string, scope: WarehouseScope, warehouseId?: string) {
    return this.db.$queryRaw<
      {
        batchId: string;
        batchNo: string;
        warehouseId: string;
        expiryDate: Date | null;
        mfgDate: Date | null;
        physical: number;
        available: number;
        reserved: number;
        binIds: (string | null)[];
        binQtys: number[];
        qcHold: number;
        quarantined: number;
        isOpening: boolean;
      }[]
    >`
      SELECT p."batchId", b."batchNo", p."warehouseId", b."expiryDate", b."mfgDate", b."isOpening",
        sum(${Prisma.raw(phys('p'))})::int AS physical,
        sum(p."available")::int AS available,
        sum(p."reserved" + p."picked" + p."packed")::int AS reserved,
        array_agg(p."binId" ORDER BY p."available" DESC) AS "binIds",
        array_agg(${Prisma.raw(phys('p'))} ORDER BY p."available" DESC)::int[] AS "binQtys",
        sum(p."qcHold")::int AS "qcHold", sum(p."quarantined")::int AS quarantined
      FROM "warehouse_stock_positions" p JOIN "warehouse_batches" b ON b."id" = p."batchId"
      WHERE p."variantId" = ${variantId}::uuid ${inScope('p."warehouseId"', scope, warehouseId)}
      GROUP BY p."batchId", b."batchNo", p."warehouseId", b."expiryDate", b."mfgDate", b."isOpening"
      HAVING sum(${Prisma.raw(phys('p'))}) > 0
      ORDER BY b."expiryDate" ASC NULLS LAST, b."batchNo"`;
  }

  positionsOfBatch(batchId: string, scope: WarehouseScope, warehouseId?: string) {
    return withPrismaErrors(() =>
      this.db.wmsStockPosition.findMany({
        where: {
          batchId,
          ...(warehouseId !== undefined
            ? { warehouseId }
            : scope === 'ALL'
              ? {}
              : { warehouseId: { in: [...scope] } }),
        },
        orderBy: { available: 'desc' },
      }),
    );
  }

  receiptsOfBatch(batchId: string, warehouseId?: string) {
    return this.db.$queryRaw<
      {
        receiptId: string;
        cnNo: string;
        warehouseId: string;
        receivedAt: Date;
        qty: number;
        sourceType: string;
        grnNo: string | null;
        grnPostedAt: Date | null;
        receivingId: string | null;
        unposted: number;
      }[]
    >`
      SELECT r."id" AS "receiptId", r."cnNo", r."warehouseId", r."receivedAt", sum(l."qty")::int AS qty, r."sourceType"::text,
        r."grnNo", r."grnPostedAt", r."receivingId", sum(l."pendingGrnQty" + l."rejectedUnpostedQty")::int AS unposted
      FROM "warehouse_receipt_lines" l JOIN "warehouse_receipts" r ON r."id" = l."receiptId"
      WHERE l."batchId" = ${batchId}::uuid
      ${warehouseId === undefined ? Prisma.empty : Prisma.sql`AND r."warehouseId" = ${warehouseId}::uuid`}
      GROUP BY r."id" ORDER BY r."receivedAt" ASC`;
  }

  // ── units ──

  units(
    f: {
      batchId?: string;
      variantId?: string;
      warehouseId?: string;
      status?: string;
      binId?: string;
    },
    scope: WarehouseScope,
    page: { limit: number; afterSeq: readonly unknown[] | null },
  ) {
    return withPrismaErrors(
      () =>
        this.db.$queryRaw<
          {
            qrCode: string;
            batchId: string;
            variantId: string;
            warehouseId: string | null;
            binId: string | null;
            status: string;
            seq: number;
            ownerType: string;
            lastEventAt: Date;
            batchNo: string;
          }[]
        >`
        SELECT u."qrCode", u."batchId", u."variantId", u."warehouseId", u."binId", u."status"::text,
          u."seq", u."ownerType"::text, u."lastEventAt", b."batchNo"
        FROM "warehouse_stock_units" u JOIN "warehouse_batches" b ON b."id" = u."batchId"
        WHERE true
        ${f.batchId === undefined ? Prisma.empty : Prisma.sql`AND u."batchId" = ${f.batchId}::uuid`}
        ${f.variantId === undefined ? Prisma.empty : Prisma.sql`AND u."variantId" = ${f.variantId}::uuid`}
        ${f.status === undefined ? Prisma.empty : Prisma.sql`AND u."status" = ${f.status}::"WmsStockStatus"`}
        ${f.binId === undefined ? Prisma.empty : Prisma.sql`AND u."binId" = ${f.binId}::uuid`}
        ${inScope('u."warehouseId"', scope, f.warehouseId)}
        ${after('u."batchId", u."seq"', page.afterSeq)}
        ORDER BY u."batchId", u."seq" LIMIT ${page.limit + 1}`,
    );
  }

  unit(qrCode: string) {
    return withPrismaErrors(() => this.db.wmsStockUnit.findUnique({ where: { qrCode } }));
  }

  // ── movements ──

  /** Ledger filters shared by the list, the CSV and the KPI cards. shortcut: actor / zone filters have no index of their own; pass from + to on a large ledger. */
  private movementWhere(scope: WarehouseScope, f: MovementFilter): Prisma.Sql {
    const inside = Prisma.sql`('QC_HOLD','AVAILABLE','RESERVED','PICKED','PACKED','QUARANTINED','DAMAGED','EXPIRED','RETURNED')`;
    const has = (col: string) =>
      Prisma.sql`COALESCE(m.${Prisma.raw(`"${col}"`)}::text, '') IN ${inside}`;
    return Prisma.sql`true ${inScope('m."warehouseId"', scope, f.warehouseId)}
        ${f.type === undefined ? Prisma.empty : Prisma.sql`AND m."type" = ${f.type}::"WmsMovementType"`}
        ${f.types === undefined ? Prisma.empty : Prisma.sql`AND m."type"::text = ANY(${[...f.types]}::text[])`}
        ${f.variantId === undefined ? Prisma.empty : Prisma.sql`AND m."variantId" = ${f.variantId}::uuid`}
        ${f.batchId === undefined ? Prisma.empty : Prisma.sql`AND m."batchId" = ${f.batchId}::uuid`}
        ${f.binId === undefined ? Prisma.empty : Prisma.sql`AND m."binId" = ${f.binId}::uuid`}
        ${f.zoneId === undefined ? Prisma.empty : Prisma.sql`AND m."binId" IN (SELECT z."id" FROM "warehouse_bins" z WHERE z."zoneId" = ${f.zoneId}::uuid)`}
        ${f.actorId === undefined ? Prisma.empty : Prisma.sql`AND m."actorUserId" = ${f.actorId}::uuid`}
        ${f.direction === 'in' ? Prisma.sql`AND ${has('toStatus')} AND NOT ${has('fromStatus')}` : Prisma.empty}
        ${f.direction === 'out' ? Prisma.sql`AND ${has('fromStatus')} AND NOT ${has('toStatus')}` : Prisma.empty}
        ${f.refNo === undefined ? Prisma.empty : Prisma.sql`AND m."refNo" = ${f.refNo}`}
        ${f.from === undefined ? Prisma.empty : Prisma.sql`AND m."createdAt" >= ${f.from}::date`}
        ${f.to === undefined ? Prisma.empty : Prisma.sql`AND m."createdAt" < ${f.to}::date + 1`}`;
  }

  /** D-78 N11: ledger totals for the same filters as the list. */
  async movementTotals(scope: WarehouseScope, f: MovementFilter) {
    const inside = Prisma.sql`('QC_HOLD','AVAILABLE','RESERVED','PICKED','PACKED','QUARANTINED','DAMAGED','EXPIRED','RETURNED')`;
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<
        {
          movements: number;
          inCount: number;
          inUnits: number;
          outCount: number;
          outUnits: number;
          documents: number;
        }[]
      >`
        SELECT count(*)::int AS "movements",
          count(*) FILTER (WHERE COALESCE(m."toStatus"::text, '') IN ${inside} AND NOT COALESCE(m."fromStatus"::text, '') IN ${inside})::int AS "inCount",
          COALESCE(sum(m."qty") FILTER (WHERE COALESCE(m."toStatus"::text, '') IN ${inside} AND NOT COALESCE(m."fromStatus"::text, '') IN ${inside}), 0)::int AS "inUnits",
          count(*) FILTER (WHERE COALESCE(m."fromStatus"::text, '') IN ${inside} AND NOT COALESCE(m."toStatus"::text, '') IN ${inside})::int AS "outCount",
          COALESCE(sum(m."qty") FILTER (WHERE COALESCE(m."fromStatus"::text, '') IN ${inside} AND NOT COALESCE(m."toStatus"::text, '') IN ${inside}), 0)::int AS "outUnits",
          count(DISTINCT m."refNo")::int AS "documents"
        FROM "warehouse_stock_movements" m
        WHERE ${this.movementWhere(scope, f)}`,
    );
    return (
      rows[0] ?? { movements: 0, inCount: 0, inUnits: 0, outCount: 0, outUnits: 0, documents: 0 }
    );
  }

  movements(
    scope: WarehouseScope,
    f: MovementFilter,
    page: { limit: number; offset: number | null; after: readonly unknown[] | null },
  ) {
    return withPrismaErrors(
      () =>
        this.db.$queryRaw<MovementRow[]>`
        SELECT m."id", m."createdAt", m."type"::text, m."fromStatus"::text AS "fromStatus",
          m."toStatus"::text AS "toStatus", m."qty", m."sellableDelta", m."damagedDelta",
          m."warehouseId", m."variantId", m."batchId", m."binId", m."fromBinId", m."ownerType"::text,
          m."refType", m."refId", m."refNo", m."reason", m."actorUserId",
          v."sku", v."name", b."batchNo"
        FROM "warehouse_stock_movements" m
        LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = m."variantId"
        LEFT JOIN "warehouse_batches" b ON b."id" = m."batchId"
        WHERE ${this.movementWhere(scope, f)}
        ${after('m."createdAt", m."id"', page.after === null ? null : [new Date(String(page.after[0])), page.after[1]], true)}
        ORDER BY m."createdAt" DESC, m."id" DESC
        LIMIT ${page.limit + 1} ${page.offset === null ? Prisma.empty : Prisma.sql`OFFSET ${page.offset}`}`,
    );
  }

  movement(id: string) {
    return withPrismaErrors(() => this.db.wmsStockMovement.findUnique({ where: { id } }));
  }

  /** Units issued per month for one SKU at a warehouse (restock review). */
  issuedByMonth(warehouseId: string, variantId: string, months: number) {
    return this.db.$queryRaw<{ month: string; units: number }[]>`
      SELECT to_char(date_trunc('month', "createdAt" AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM') AS month,
        sum("qty")::int AS units
      FROM "warehouse_stock_movements"
      WHERE "warehouseId" = ${warehouseId}::uuid AND "variantId" = ${variantId}::uuid AND "type" = 'ISSUE'
        AND "createdAt" > now() - make_interval(months => ${months}::int)
      GROUP BY 1 ORDER BY 1`;
  }

  // ── ownership ──

  ownershipTotals(scope: WarehouseScope, warehouseId?: string) {
    const P = Prisma.raw(phys('p'));
    return this.db.$queryRaw<
      { ownerType: string; physical: number; available: number; value: string; vendors: number }[]
    >`
      SELECT p."ownerType"::text, sum(${P})::int AS physical,
        sum(p."available")::int AS available,
        COALESCE(sum(${P} * ${Prisma.raw(PRICE)}), 0)::text AS value,
        count(DISTINCT COALESCE(p."vendorId", b."vendorId")) FILTER (WHERE ${P} > 0)::int AS vendors
      FROM "warehouse_stock_positions" p
      JOIN "warehouse_batches" b ON b."id" = p."batchId"
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
      WHERE true ${inScope('p."warehouseId"', scope, warehouseId)}
      GROUP BY p."ownerType"`;
  }

  /** D-74 01.05 ownership by vendor (keyset on vendor id). */
  ownershipVendors(
    scope: WarehouseScope,
    f: { owner: string; q?: string; warehouseId?: string },
    page: { limit: number; after: string | null },
  ) {
    const P = Prisma.raw(phys('p'));
    return this.db.$queryRaw<
      {
        vendorId: string;
        code: string;
        name: string;
        gstin: string | null;
        activeSkus: number;
        units: number;
        value: string;
        ageingOver60: number;
        returnDue: number;
        dueWithin30: number;
      }[]
    >`
      SELECT COALESCE(wv."id", ${NO_VENDOR}::uuid) AS "vendorId",
        COALESCE(max(wv."code"), 'FARMX') AS "code", COALESCE(max(wv."name"), 'FarmX Central') AS "name",
        max(wv."gstin") AS "gstin",
        count(DISTINCT p."variantId")::int AS "activeSkus", sum(${P})::int AS units,
        COALESCE(sum(${P} * ${Prisma.raw(PRICE)}), 0)::text AS value,
        COALESCE(sum(${P}) FILTER (WHERE p."firstReceivedAt" < (now() AT TIME ZONE 'UTC') - interval '60 days'), 0)::int AS "ageingOver60",
        -- D-84: counted from the vendor's challan; "due" = the day the goods have to be on their way back
        COALESCE(sum(${P}) FILTER (WHERE p."challanDate" + LEAST(COALESCE(r."returnWindowDays", ${SOR_MAX_DAYS}::int), ${SOR_MAX_DAYS}::int) - ${SOR_RETURN_BEFORE}::int <= (now() AT TIME ZONE 'Asia/Kolkata')::date), 0)::int AS "returnDue",
        COALESCE(sum(${P}) FILTER (WHERE p."challanDate" + LEAST(COALESCE(r."returnWindowDays", ${SOR_MAX_DAYS}::int), ${SOR_MAX_DAYS}::int) - ${SOR_ALERT_BEFORE}::int <= (now() AT TIME ZONE 'Asia/Kolkata')::date), 0)::int AS "dueWithin30"
      FROM "warehouse_stock_positions" p
      JOIN "warehouse_batches" b ON b."id" = p."batchId"
      LEFT JOIN "warehouse_vendors" wv ON wv."id" = COALESCE(p."vendorId", b."vendorId")
      -- D-77 W19.06: SOR return window of the active ownership rule (BL-09 default 180 days)
      LEFT JOIN "warehouse_ownership_rules" r
        ON r."status" = 'ACTIVE' AND r."vendorId" = wv."id" AND r."variantId" = p."variantId"
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
      WHERE p."ownerType" = ${f.owner}::"WmsOwnerType" AND ${P} > 0 ${inScope('p."warehouseId"', scope, f.warehouseId)}
      ${f.q === undefined ? Prisma.empty : Prisma.sql`AND (wv."name" ILIKE ${`%${f.q}%`} OR wv."code" ILIKE ${`%${f.q}%`})`}
      ${page.after === null ? Prisma.empty : Prisma.sql`AND COALESCE(wv."id", ${NO_VENDOR}::uuid) > ${page.after}::uuid`}
      GROUP BY 1 ORDER BY 1 LIMIT ${page.limit + 1}`;
  }

  /** D-74 donut / explorer: in-stock SKUs + physical per root category or brand. */
  groupTotals(
    scope: WarehouseScope,
    warehouseId: string | undefined,
    by: 'category' | 'brand' | 'sub',
  ) {
    // 'sub' = the second level of the category path (the SKU's own root when it has no child level).
    const key = Prisma.raw(
      by === 'brand'
        ? 'v."brandId"'
        : by === 'sub'
          ? 'COALESCE(v."categoryPath"[2], v."rootCategoryId")'
          : 'v."rootCategoryId"',
    );
    return this.db.$queryRaw<
      {
        key: string | null;
        name: string | null;
        skus: number;
        physical: number;
        parentKey: string | null;
      }[]
    >`
      SELECT ${key} AS key, ${by === 'brand' ? Prisma.sql`max(v."brandName")` : Prisma.sql`NULL::text`} AS name,
        max(v."rootCategoryId"::text) AS "parentKey",
        count(DISTINCT s."variantId") FILTER (WHERE ${Prisma.raw(phys('s'))} > 0)::int AS skus,
        sum(${Prisma.raw(phys('s'))})::int AS physical
      FROM "warehouse_stock_summary" s
      JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId"
      WHERE true ${inScope('s."warehouseId"', scope, warehouseId)}
      GROUP BY ${key}`;
  }

  /** D-74 03.01 brand × category explorer cells. */
  brandCategoryCells(scope: WarehouseScope) {
    return this.db.$queryRaw<
      {
        brandId: string;
        brandName: string | null;
        rootCategoryId: string | null;
        warehouseId: string;
        physical: number;
      }[]
    >`
      SELECT v."brandId", max(v."brandName") AS "brandName", v."rootCategoryId", s."warehouseId",
        sum(${Prisma.raw(phys('s'))})::int AS physical
      FROM "warehouse_stock_summary" s
      JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId"
      WHERE true ${inScope('s."warehouseId"', scope)}
      GROUP BY v."brandId", v."rootCategoryId", s."warehouseId"`;
  }

  /** Bins holding each SKU (product list primary bin + bin count). */
  productBins(variantIds: readonly string[], scope: WarehouseScope, warehouseId?: string) {
    if (variantIds.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw<{ variantId: string; binId: string; qty: number }[]>`
      SELECT p."variantId", p."binId", sum(${Prisma.raw(phys('p'))})::int AS qty
      FROM "warehouse_stock_positions" p
      WHERE p."variantId" = ANY(${[...variantIds]}::uuid[]) AND p."binId" IS NOT NULL
      ${inScope('p."warehouseId"', scope, warehouseId)}
      GROUP BY p."variantId", p."binId" HAVING sum(${Prisma.raw(phys('p'))}) > 0`;
  }

  /** Available vs minimum per warehouse × SKU (All Stock level status). */
  levels(pairs: readonly { warehouseId: string; variantId: string }[]) {
    if (pairs.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw<
      { warehouseId: string; variantId: string; available: number; reorderLevel: number }[]
    >`
      SELECT s."warehouseId", s."variantId", s."available", COALESCE(t."reorderLevel", 0)::int AS "reorderLevel"
      FROM unnest(${pairs.map((x) => x.warehouseId)}::uuid[], ${pairs.map((x) => x.variantId)}::uuid[]) AS k(w, v)
      JOIN "warehouse_stock_summary" s ON s."warehouseId" = k.w AND s."variantId" = k.v
      LEFT JOIN "warehouse_stock_thresholds" t ON t."warehouseId" = k.w AND t."variantId" = k.v`;
  }

  /** Unposted units + stock value of one SKU. */
  async variantFigures(scope: WarehouseScope, variantId: string, warehouseId?: string) {
    const rows = await this.db.$queryRaw<{ unposted: number; value: string }[]>`
      SELECT COALESCE(sum(s."pendingGrnQty" + s."rejectedUnpostedQty"), 0)::int AS unposted,
        COALESCE(sum(${Prisma.raw(phys('s'))} * ${Prisma.raw(PRICE)}), 0)::text AS value
      FROM "warehouse_stock_summary" s
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId"
      WHERE s."variantId" = ${variantId}::uuid ${inScope('s."warehouseId"', scope, warehouseId)}`;
    return rows[0] ?? { unposted: 0, value: '0' };
  }

  /** 03.49 SKU health: in stock / low / out (same rule as the product list) + non-moving (DEAD). */
  async skuHealth(scope: WarehouseScope, warehouseId?: string) {
    const rows = await this.db.$queryRaw<
      { total: number; inStock: number; low: number; out: number; nonMoving: number }[]
    >`
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE g.a > g.r)::int AS "inStock",
        count(*) FILTER (WHERE g.a > 0 AND g.a <= g.r)::int AS low,
        count(*) FILTER (WHERE g.a = 0)::int AS out,
        count(*) FILTER (WHERE g.dead)::int AS "nonMoving"
      FROM (
        SELECT s."variantId", sum(s."available") AS a, COALESCE(sum(t."reorderLevel"), 0) AS r,
          bool_or(s."velocityClass" = 'DEAD') AS dead
        FROM "warehouse_stock_summary" s
        LEFT JOIN "warehouse_stock_thresholds" t ON t."warehouseId" = s."warehouseId" AND t."variantId" = s."variantId"
        WHERE true ${inScope('s."warehouseId"', scope, warehouseId)}
        GROUP BY s."variantId") g`;
    return rows[0] ?? { total: 0, inStock: 0, low: 0, out: 0, nonMoving: 0 };
  }

  /** Units issued in the last 30 days (days on hand). */
  async issued30(scope: WarehouseScope, warehouseId?: string): Promise<number> {
    const rows = await this.db.$queryRaw<{ n: number }[]>`
      SELECT COALESCE(sum("issued30d"), 0)::int AS n FROM "warehouse_stock_summary"
      WHERE true ${inScope('"warehouseId"', scope, warehouseId)}`;
    return rows[0]?.n ?? 0;
  }

  ownership(
    scope: WarehouseScope,
    f: { model?: string; vendorId?: string; q?: string; warehouseId?: string },
    page: { limit: number; offset: number | null; after: readonly unknown[] | null },
  ) {
    return this.db.$queryRaw<
      {
        variantId: string;
        name: string;
        sku: string;
        vendorId: string | null;
        warehouseId: string;
        ownerType: string;
        physical: number;
        available: number;
        topBatchId: string;
      }[]
    >`
      SELECT * FROM (
        SELECT p."variantId", v."name", v."sku", COALESCE(p."vendorId", b."vendorId") AS "vendorId",
          p."warehouseId", p."ownerType"::text AS "ownerType",
          sum(${Prisma.raw(phys('p'))})::int AS physical,
          sum(p."available")::int AS available,
          (array_agg(p."batchId" ORDER BY p."available" DESC))[1] AS "topBatchId"
        FROM "warehouse_stock_positions" p
        JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
        JOIN "warehouse_batches" b ON b."id" = p."batchId"
        WHERE true ${inScope('p."warehouseId"', scope, f.warehouseId)}
        ${f.model === undefined ? Prisma.empty : Prisma.sql`AND p."ownerType" = ${f.model}::"WmsOwnerType"`}
        ${f.vendorId === undefined ? Prisma.empty : Prisma.sql`AND (p."vendorId" = ${f.vendorId}::uuid OR b."vendorId" = ${f.vendorId}::uuid)`}
        ${f.q === undefined ? Prisma.empty : Prisma.sql`AND v."searchText" ILIKE ${`%${f.q.toLowerCase()}%`}`}
        GROUP BY p."variantId", v."name", v."sku", COALESCE(p."vendorId", b."vendorId"), p."warehouseId", p."ownerType"
        HAVING sum(${Prisma.raw(phys('p'))}) > 0
      ) g
      WHERE true ${after('g."name", g."warehouseId", g."ownerType", g."variantId"', page.after)}
      ORDER BY g."name", g."warehouseId", g."ownerType", g."variantId"
      LIMIT ${page.limit + 1} ${page.offset === null ? Prisma.empty : Prisma.sql`OFFSET ${page.offset}`}`;
  }

  // ── depletion alerts / restock plan ──

  /**
   * SKUs at or below the minimum (or out of sellable stock), with threshold, target and open
   * inbound (approved / in-transit restock lines not yet received).
   */
  alerts(
    scope: WarehouseScope,
    f: {
      type?: 'all' | 'low' | 'out' | 'plan';
      warehouseId?: string;
      q?: string;
      vendorId?: string;
      brandId?: string;
    },
    page: { limit: number; offset: number | null; after: readonly unknown[] | null },
  ) {
    return this.db.$queryRaw<AlertRow[]>`
      SELECT * FROM (
        SELECT s."warehouseId", s."variantId", v."sku", v."name", v."brandName", v."brandId",
          s."available", COALESCE(t."reorderLevel",0) AS "reorderLevel",
          COALESCE(t."targetStock",0) AS "targetStock", COALESCE(t."safetyStock",0) AS "safetyStock",
          COALESCE(ib.qty, 0)::int AS inbound,
          (SELECT vv."vendorId" FROM "warehouse_vendor_variants" vv
             WHERE vv."variantId" = s."variantId" ORDER BY vv."isPreferred" DESC LIMIT 1) AS "vendorId",
          GREATEST(
            CASE WHEN COALESCE(t."targetStock",0) > 0 THEN t."targetStock" ELSE COALESCE(t."reorderLevel",0) END
              - s."available" - COALESCE(ib.qty, 0), 0)::int AS suggested,
          CASE WHEN s."available" = 0 THEN 'OUT' WHEN s."available" <= COALESCE(t."reorderLevel",0) THEN 'LOW' ELSE 'OK' END AS state
        FROM "warehouse_stock_summary" s
        JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId"
        LEFT JOIN "warehouse_stock_thresholds" t ON t."warehouseId" = s."warehouseId" AND t."variantId" = s."variantId"
        LEFT JOIN LATERAL (
          SELECT sum(GREATEST(COALESCE(l."approvedQty", l."requestedQty") - l."receivedQty", 0))::int AS qty
          FROM "warehouse_restock_lines" l JOIN "warehouse_restock_requests" r ON r."id" = l."requestId"
          WHERE r."destWarehouseId" = s."warehouseId" AND l."variantId" = s."variantId"
            AND r."status" IN ('APPROVED','IN_TRANSIT','PARTIALLY_RECEIVED')
        ) ib ON true
        WHERE v."isActive" ${inScope('s."warehouseId"', scope, f.warehouseId)}
        ${f.q === undefined ? Prisma.empty : Prisma.sql`AND v."searchText" ILIKE ${`%${f.q.toLowerCase()}%`}`}
        ${f.brandId === undefined ? Prisma.empty : Prisma.sql`AND v."brandId" = ${f.brandId}::uuid`}
      ) a
      WHERE true
      ${f.type === 'low' ? Prisma.sql`AND a.state = 'LOW'` : Prisma.empty}
      ${f.type === 'out' ? Prisma.sql`AND a.state = 'OUT' AND (a."reorderLevel" > 0 OR a."targetStock" > 0)` : Prisma.empty}
      ${f.type === 'all' || f.type === undefined ? Prisma.sql`AND (a.state = 'LOW' OR (a.state = 'OUT' AND (a."reorderLevel" > 0 OR a."targetStock" > 0)))` : Prisma.empty}
      ${f.type === 'plan' ? Prisma.sql`AND a.suggested > 0` : Prisma.empty}
      ${f.vendorId === undefined ? Prisma.empty : Prisma.sql`AND a."vendorId" = ${f.vendorId}::uuid`}
      ${after('a."available", a."warehouseId", a."variantId"', page.after)}
      ORDER BY a."available", a."warehouseId", a."variantId"
      LIMIT ${page.limit + 1} ${page.offset === null ? Prisma.empty : Prisma.sql`OFFSET ${page.offset}`}`;
  }

  async alertCounts(scope: WarehouseScope, warehouseId?: string) {
    const rows = await this.db.$queryRaw<{ low: number; out: number; suggested: number }[]>`
      SELECT count(*) FILTER (WHERE s."available" > 0 AND s."available" <= t."reorderLevel")::int AS low,
        count(*) FILTER (WHERE s."available" = 0 AND (t."reorderLevel" > 0 OR t."targetStock" > 0))::int AS out,
        COALESCE(sum(GREATEST(CASE WHEN t."targetStock" > 0 THEN t."targetStock" ELSE t."reorderLevel" END - s."available", 0))
          FILTER (WHERE s."available" <= t."reorderLevel" OR s."available" = 0), 0)::int AS suggested
      FROM "warehouse_stock_summary" s
      JOIN "warehouse_stock_thresholds" t ON t."warehouseId" = s."warehouseId" AND t."variantId" = s."variantId"
      WHERE true ${inScope('s."warehouseId"', scope, warehouseId)}`;
    return rows[0] ?? { low: 0, out: 0, suggested: 0 };
  }

  /** Distinct batches with units in reserved / picked / packed (W4.05 "Reserved batches"). */
  async reservedBatchCount(scope: WarehouseScope, warehouseId?: string) {
    const rows = await this.db.$queryRaw<{ n: number }[]>`
      SELECT count(DISTINCT p."batchId")::int AS n FROM "warehouse_stock_positions" p
      WHERE (p."reserved" + p."picked" + p."packed") > 0 ${inScope('p."warehouseId"', scope, warehouseId)}`;
    return rows[0]?.n ?? 0;
  }

  // ── filter options ──

  brands(scope: WarehouseScope, q: string | undefined, limit: number) {
    return this.db.$queryRaw<{ id: string; name: string | null }[]>`
      SELECT DISTINCT v."brandId" AS id, v."brandName" AS name FROM "warehouse_variant_projection" v
      WHERE EXISTS (SELECT 1 FROM "warehouse_stock_summary" s WHERE s."variantId" = v."variantId" ${inScope('s."warehouseId"', scope)})
      ${q === undefined ? Prisma.empty : Prisma.sql`AND v."brandName" ILIKE ${`%${q}%`}`}
      ORDER BY 2 LIMIT ${limit}`;
  }

  categoriesInStock(scope: WarehouseScope) {
    return this.db.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT unnest(v."categoryPath") AS id FROM "warehouse_variant_projection" v
      WHERE EXISTS (SELECT 1 FROM "warehouse_stock_summary" s WHERE s."variantId" = v."variantId" ${inScope('s."warehouseId"', scope)})`;
  }

  /**
   * Header search (D-56 portal `GET /search`): SKU, batch, unit QR, receipt (CN / RT), restock
   * request (RST) and transfer (TR) numbers, each capped at `limit` rows, scoped. D-74: GRN and PO
   * numbers (unique indexes) only when the query starts with GRN / PO.
   */
  search(scope: WarehouseScope, q: string, limit: number) {
    const up = q.toUpperCase();
    const prefix = `${up}%`;
    return this.db.$queryRaw<
      { type: string; id: string; title: string; subtitle: string; warehouseId: string | null }[]
    >`
      (SELECT 'sku' AS type, v."variantId"::text AS id, v."name" AS title, v."sku" AS subtitle,
          NULL::text AS "warehouseId"
        FROM "warehouse_variant_projection" v
        WHERE v."isActive" AND (v."sku" ILIKE ${prefix} OR v."searchText" ILIKE ${`%${q.toLowerCase()}%`})
          AND EXISTS (SELECT 1 FROM "warehouse_stock_summary" s WHERE s."variantId" = v."variantId" ${inScope('s."warehouseId"', scope)})
        ORDER BY v."name" LIMIT ${limit})
      UNION ALL
      (SELECT 'batch', b."id"::text, b."batchNo", v."sku" || ' · ' || v."name",
          (array_agg(p."warehouseId"::text ORDER BY p."available" DESC))[1]
        FROM "warehouse_batches" b
        JOIN "warehouse_variant_projection" v ON v."variantId" = b."variantId"
        JOIN "warehouse_stock_positions" p ON p."batchId" = b."id"
        WHERE b."batchNo" LIKE ${prefix} ${inScope('p."warehouseId"', scope)}
        GROUP BY b."id", b."batchNo", v."sku", v."name" ORDER BY b."batchNo" LIMIT ${limit})
      UNION ALL
      (SELECT 'unit', u."qrCode", u."qrCode", u."status"::text, u."warehouseId"::text
        FROM "warehouse_stock_units" u
        WHERE u."qrCode" LIKE ${prefix} AND u."warehouseId" IS NOT NULL ${inScope('u."warehouseId"', scope)}
        ORDER BY u."qrCode" LIMIT ${limit})
      UNION ALL
      (SELECT 'receipt', r."id"::text, r."cnNo", r."sourceType"::text || ' · ' || to_char(r."receivedAt", 'DD Mon YYYY'),
          r."warehouseId"::text
        FROM "warehouse_receipts" r
        WHERE r."cnNo" LIKE ${prefix} ${inScope('r."warehouseId"', scope)}
        ORDER BY r."cnNo" DESC LIMIT ${limit})
      UNION ALL
      (SELECT 'restock', r."id"::text, r."requestNo", r."type"::text || ' · ' || r."status"::text,
          r."destWarehouseId"::text
        FROM "warehouse_restock_requests" r
        WHERE r."requestNo" LIKE ${prefix}
          ${scope === 'ALL' ? Prisma.empty : Prisma.sql`AND (r."destWarehouseId" = ANY(${[...scope]}::uuid[]) OR r."sourceWarehouseId" = ANY(${[...scope]}::uuid[]))`}
        ORDER BY r."requestNo" DESC LIMIT ${limit})
      UNION ALL
      (SELECT 'transfer', t."id"::text, t."trNo", t."status"::text, t."destWarehouseId"::text
        FROM "warehouse_transfers" t
        WHERE t."trNo" LIKE ${prefix}
          ${scope === 'ALL' ? Prisma.empty : Prisma.sql`AND (t."destWarehouseId" = ANY(${[...scope]}::uuid[]) OR t."sourceWarehouseId" = ANY(${[...scope]}::uuid[]))`}
        ORDER BY t."trNo" DESC LIMIT ${limit})
      ${
        up.startsWith('GRN')
          ? Prisma.sql`UNION ALL
      (SELECT 'grn', r."id"::text, r."grnNo", r."cnNo", r."warehouseId"::text
        FROM "warehouse_receipts" r
        WHERE r."grnNo" LIKE ${prefix} ${inScope('r."warehouseId"', scope)}
        ORDER BY r."grnNo" DESC LIMIT ${limit})`
          : Prisma.empty
      }
      ${
        up.startsWith('PO')
          ? Prisma.sql`UNION ALL
      (SELECT 'po', r."id"::text, r."poNo", r."requestNo" || ' · ' || r."status"::text, r."destWarehouseId"::text
        FROM "warehouse_restock_requests" r
        WHERE r."poNo" LIKE ${prefix} ${inScope('r."destWarehouseId"', scope)}
        ORDER BY r."poNo" DESC LIMIT ${limit})`
          : Prisma.empty
      }`;
  }

  batchNos(scope: WarehouseScope, q: string | undefined, limit: number) {
    return this.db.$queryRaw<{ id: string; name: string }[]>`
      SELECT b."id", b."batchNo" AS name FROM "warehouse_batches" b
      WHERE EXISTS (SELECT 1 FROM "warehouse_stock_positions" p WHERE p."batchId" = b."id" ${inScope('p."warehouseId"', scope)})
      ${q === undefined ? Prisma.empty : Prisma.sql`AND lower(b."batchNo") LIKE ${`%${q.toLowerCase()}%`}`}
      ORDER BY b."batchNo" LIMIT ${limit}`;
  }

  /** D-78 C48: batches with stock on hand in scope, and how many have a VALID certificate. */
  async coaCoverage(scope: 'ALL' | readonly string[], warehouseId?: string) {
    const where =
      warehouseId !== undefined
        ? Prisma.sql`AND p."warehouseId" = ${warehouseId}::uuid`
        : scope === 'ALL'
          ? Prisma.empty
          : Prisma.sql`AND p."warehouseId" = ANY(${[...scope]}::uuid[])`;
    const [r] = await this.db.$queryRaw<{ batches: number; valid: number }[]>`
      SELECT count(*)::int AS batches, count(*) FILTER (WHERE b."certificateStatus" = 'VALID')::int AS valid
      FROM "warehouse_batches" b
      WHERE EXISTS (SELECT 1 FROM "warehouse_stock_positions" p WHERE p."batchId" = b."id"
        AND p."qcHold" + p."available" + p."reserved" + p."picked" + p."packed" + p."quarantined" > 0 ${where})`;
    return r ?? { batches: 0, valid: 0 };
  }
}

export interface RecordRow {
  positionId: string;
  warehouseId: string;
  variantId: string;
  batchId: string;
  binId: string | null;
  ownerType: string;
  vendorId: string | null;
  expiryDate: Date | null;
  receivedAt: Date;
  reviewFields: string[];
  onHand: number;
  available: number;
  reserved: number;
  qcHold: number;
  quarantined: number;
  damaged: number;
  expired: number;
  returned: number;
  batchNo: string;
  mfgDate: Date | null;
  batchVendorId: string | null;
  isOpening: boolean;
  sku: string;
  name: string;
  brandName: string | null;
  packLabel: string;
  imageUrl: string | null;
  sortKey: unknown;
}

export interface BatchListFilter {
  warehouseId?: string;
  zoneId?: string;
  q?: string;
  manufacturer?: string;
  expiry?: string;
  coaStatus?: 'VALID' | 'PENDING' | 'EXPIRED' | 'NONE' | 'REJECTED';
}
export interface BatchListRow {
  batchId: string;
  batchNo: string;
  variantId: string;
  mfgDate: Date | null;
  expiryDate: Date | null;
  certificateStatus: string;
  coaRef: string | null;
  sku: string | null;
  name: string | null;
  manufacturerName: string | null;
  packLabel: string | null;
  onHand: number;
  binCount: number;
  primaryBinId: string | null;
  ownerType: string;
}
export interface RuleRow {
  warehouseId: string;
  variantId: string;
  sku: string;
  name: string;
  packLabel: string | null;
  reorderLevel: number;
  safetyStock: number;
  targetStock: number;
  available: number;
  inbound: number;
  vendorId: string | null;
  vendorName: string | null;
  leadTimeDays: number | null;
  recommendedQty: number;
  state: string;
}
export interface MismatchRow {
  variantId: string;
  sku: string | null;
  name: string | null;
  rootCategoryId: string | null;
  physical: number;
  difference: number;
  price: number;
}
export interface MovementFilter {
  type?: string;
  types?: readonly string[];
  warehouseId?: string;
  variantId?: string;
  batchId?: string;
  binId?: string;
  zoneId?: string;
  actorId?: string;
  direction?: 'in' | 'out';
  refNo?: string;
  from?: string;
  to?: string;
}
export interface MovementRow {
  fromBinId?: string | null;
  id: string;
  createdAt: Date;
  type: string;
  fromStatus: string | null;
  toStatus: string | null;
  qty: number;
  sellableDelta: number;
  damagedDelta: number;
  warehouseId: string;
  variantId: string;
  batchId: string;
  binId: string | null;
  ownerType: string;
  refType: string;
  refId: string | null;
  refNo: string | null;
  reason: string | null;
  actorUserId: string | null;
  sku: string | null;
  name: string | null;
  batchNo: string | null;
}

export interface AlertRow {
  warehouseId: string;
  variantId: string;
  sku: string;
  name: string;
  brandName: string | null;
  brandId: string;
  available: number;
  reorderLevel: number;
  targetStock: number;
  safetyStock: number;
  inbound: number;
  vendorId: string | null;
  suggested: number;
  state: 'OUT' | 'LOW' | 'OK';
}
