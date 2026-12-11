import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

type Db = Cradle['db'];

export interface UnitLabelRow {
  qrCode: string;
  batchId: string;
  variantId: string;
  warehouseId: string | null;
  binId: string | null;
  status: string;
  seq: number;
  parentCode: string | null;
  labelJobId: string | null;
  printStatus: string | null;
  printCount: number;
  scanStatus: string | null;
  lastScannedAt: Date | null;
}

const UNIT_COLS = Prisma.sql`"qrCode", "batchId", "variantId", "warehouseId", "binId", "status"::text AS "status",
  "seq", "parentCode", "labelJobId", "printStatus", "printCount", "scanStatus", "lastScannedAt"`;

/** D-74 W7: unit QR rows as labels (stock feature owns `warehouse_stock_units`). */
export class StockUnitsRepository {
  private readonly db: Db;

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** Every position id of a batch (all warehouses), for one ordered lock. */
  async batchPositionIds(tx: Tx, batchId: string): Promise<string[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "warehouse_stock_positions" WHERE "batchId" = ${batchId}::uuid`;
    return rows.map((r) => r.id);
  }

  /**
   * Claim `qty` unlabelled in-custody units (unbinned QC_HOLD / AVAILABLE, newest first = this
   * CN's units) for a label job; the leaf parent of unit i (0-based, seq order) is
   * `parentPrefix + (i / leafPer + 1)`. Returns how many were claimed.
   */
  claim(
    tx: Tx,
    c: {
      jobId: string;
      batchId: string;
      warehouseId: string;
      qty: number;
      parentPrefix: string | null;
      leafPer: number;
    },
  ): Promise<number> {
    return tx.$executeRaw`
      WITH locked AS (
        SELECT "qrCode", "seq" FROM "warehouse_stock_units"
        WHERE "batchId" = ${c.batchId}::uuid AND "warehouseId" = ${c.warehouseId}::uuid
          AND "binId" IS NULL AND "labelJobId" IS NULL
          AND "status" IN ('QC_HOLD'::"WmsStockStatus", 'AVAILABLE'::"WmsStockStatus")
        ORDER BY "seq" DESC LIMIT ${c.qty} FOR UPDATE),
      pick AS (SELECT "qrCode", (row_number() OVER (ORDER BY "seq") - 1)::int AS i FROM locked)
      UPDATE "warehouse_stock_units" u SET "labelJobId" = ${c.jobId}::uuid,
        "printStatus" = 'NOT_PRINTED', "scanStatus" = 'NOT_SCANNED', "printCount" = 0, "lastScannedAt" = NULL,
        "parentCode" = CASE WHEN ${c.parentPrefix}::text IS NULL THEN NULL
          ELSE ${c.parentPrefix}::text || lpad(((pick.i / ${Math.max(1, c.leafPer)}::int) + 1)::text, 4, '0') END
      FROM pick WHERE u."qrCode" = pick."qrCode"`;
  }

  /** Units a job could claim right now (same filter as `claim`). */
  async claimable(tx: Tx, batchId: string, warehouseId: string): Promise<number> {
    const r = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM "warehouse_stock_units"
      WHERE "batchId" = ${batchId}::uuid AND "warehouseId" = ${warehouseId}::uuid
        AND "binId" IS NULL AND "labelJobId" IS NULL
        AND "status" IN ('QC_HOLD'::"WmsStockStatus", 'AVAILABLE'::"WmsStockStatus")`;
    return r[0]?.n ?? 0;
  }

  /** Cancel: the job's units go back to unlabelled (they stay stock units). */
  release(tx: Tx, jobId: string): Promise<number> {
    return tx.$executeRaw`
      UPDATE "warehouse_stock_units" SET "labelJobId" = NULL, "parentCode" = NULL, "printStatus" = NULL,
        "scanStatus" = NULL, "printCount" = 0, "lastScannedAt" = NULL
      WHERE "labelJobId" = ${jobId}::uuid`;
  }

  async printedOfJob(tx: Tx, jobId: string): Promise<number> {
    const r = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM "warehouse_stock_units" WHERE "labelJobId" = ${jobId}::uuid AND "printCount" > 0`;
    return r[0]?.n ?? 0;
  }

  /** Units of some jobs, keyset by qrCode. */
  list(f: {
    jobIds: readonly string[];
    printStatus?: string;
    scanStatus?: string;
    q?: string;
    after?: string;
    unsent?: boolean;
    limit: number;
  }): Promise<UnitLabelRow[]> {
    if (f.jobIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(
      () => this.db.$queryRaw<UnitLabelRow[]>`
        SELECT ${UNIT_COLS} FROM "warehouse_stock_units"
        WHERE "labelJobId" = ANY(${[...f.jobIds]}::uuid[])
          ${f.printStatus === undefined ? Prisma.empty : Prisma.sql`AND "printStatus" = ${f.printStatus}`}
          ${f.scanStatus === undefined ? Prisma.empty : Prisma.sql`AND "scanStatus" = ${f.scanStatus}`}
          ${f.unsent === true ? Prisma.sql`AND "printCount" = 0` : Prisma.empty}
          ${f.q === undefined ? Prisma.empty : Prisma.sql`AND "qrCode" LIKE ${`${f.q.toUpperCase().replace(/[%_\\]/g, '')}%`}`}
          ${f.after === undefined ? Prisma.empty : Prisma.sql`AND "qrCode" > ${f.after}`}
        ORDER BY "qrCode" LIMIT ${f.limit}`,
    );
  }

  /** Facet counts of some jobs' units (print / scan status). */
  facets(
    jobIds: readonly string[],
  ): Promise<{ printStatus: string | null; scanStatus: string | null; n: number }[]> {
    if (jobIds.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw`
      SELECT "printStatus", "scanStatus", count(*)::int AS n FROM "warehouse_stock_units"
      WHERE "labelJobId" = ANY(${[...jobIds]}::uuid[]) GROUP BY 1, 2`;
  }

  byCodes(codes: readonly string[], tx?: Tx): Promise<UnitLabelRow[]> {
    if (codes.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).$queryRaw<UnitLabelRow[]>`
      SELECT ${UNIT_COLS} FROM "warehouse_stock_units" WHERE "qrCode" = ANY(${[...new Set(codes)]}::text[])`;
  }

  /** Sent to a printer: printCount + 1 (atomic; reprints never lose a count). */
  bumpPrint(tx: Tx, codes: readonly string[]): Promise<number> {
    if (codes.length === 0) return Promise.resolve(0);
    return tx.$executeRaw`
      UPDATE "warehouse_stock_units" SET "printCount" = "printCount" + 1
      WHERE "qrCode" = ANY(${[...new Set(codes)]}::text[]) AND "labelJobId" IS NOT NULL`;
  }

  setPrinted(tx: Tx, codes: readonly string[]): Promise<number> {
    if (codes.length === 0) return Promise.resolve(0);
    return tx.$executeRaw`
      UPDATE "warehouse_stock_units" SET "printStatus" = 'PRINTED'
      WHERE "qrCode" = ANY(${[...new Set(codes)]}::text[]) AND "labelJobId" IS NOT NULL`;
  }

  setScan(tx: Tx, code: string, status: 'VERIFIED' | 'INVALID'): Promise<number> {
    return tx.$executeRaw`
      UPDATE "warehouse_stock_units" SET "scanStatus" = ${status}, "lastScannedAt" = now()
      WHERE "qrCode" = ${code} AND "labelJobId" IS NOT NULL`;
  }

  /** Per leaf parent: distinct unit locations (warehouse | bin | status) and unit count. */
  locations(
    tx: Tx | undefined,
    parentCodes: readonly string[],
  ): Promise<{ parentCode: string; locs: string[]; units: number }[]> {
    if (parentCodes.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).$queryRaw`
      SELECT "parentCode", array_agg(DISTINCT concat_ws('|', "warehouseId"::text, coalesce("binId"::text, '-'), "status"::text)) AS "locs",
        count(*)::int AS "units"
      FROM "warehouse_stock_units" WHERE "parentCode" = ANY(${[...new Set(parentCodes)]}::text[])
      GROUP BY "parentCode"`;
  }

  unitsOfParents(parentCodes: readonly string[], tx?: Tx): Promise<UnitLabelRow[]> {
    if (parentCodes.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).$queryRaw<UnitLabelRow[]>`
      SELECT ${UNIT_COLS} FROM "warehouse_stock_units"
      WHERE "parentCode" = ANY(${[...new Set(parentCodes)]}::text[]) ORDER BY "seq"`;
  }

  /** D-75: one parent label of live units per (batch, bin) — the pick plan's pallet lookup. */
  parentCodesAt(
    warehouseId: string,
    lots: readonly { batchId: string; binId: string | null }[],
  ): Promise<{ batchId: string; binId: string | null; parentCode: string }[]> {
    if (lots.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw`
      SELECT a.batch::text AS "batchId", a.bin::text AS "binId", p.code AS "parentCode"
      FROM unnest(${lots.map((l) => l.batchId)}::uuid[], ${lots.map((l) => l.binId)}::uuid[]) AS a(batch, bin)
      CROSS JOIN LATERAL (SELECT u."parentCode" AS code FROM "warehouse_stock_units" u
        WHERE u."batchId" = a.batch AND u."warehouseId" = ${warehouseId}::uuid
          AND u."status" IN ('AVAILABLE','RESERVED','PICKED') AND u."binId" IS NOT DISTINCT FROM a.bin
          AND u."parentCode" IS NOT NULL LIMIT 1) p`;
  }

  reparent(tx: Tx, from: string, to: string): Promise<number> {
    return tx.$executeRaw`UPDATE "warehouse_stock_units" SET "parentCode" = ${to} WHERE "parentCode" = ${from}`;
  }

  /** Units / printed / verified per job (queue + job progress). */
  jobStats(
    jobIds: readonly string[],
  ): Promise<{ labelJobId: string; total: number; printed: number; verified: number }[]> {
    if (jobIds.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw`
      SELECT "labelJobId", count(*)::int AS "total",
        count(*) FILTER (WHERE "printStatus" = 'PRINTED')::int AS "printed",
        count(*) FILTER (WHERE "scanStatus" = 'VERIFIED')::int AS "verified"
      FROM "warehouse_stock_units" WHERE "labelJobId" = ANY(${[...jobIds]}::uuid[]) GROUP BY 1`;
  }

  /** D-75 pick scan: unit rows by code with owner + shipment, locked (code order). */
  lockForPick(tx: Tx, codes: readonly string[]) {
    return tx.$queryRaw<
      {
        qrCode: string;
        batchId: string;
        warehouseId: string | null;
        binId: string | null;
        ownerType: string;
        status: string;
        shipmentId: string | null;
        parentCode: string | null;
      }[]
    >`SELECT "qrCode", "batchId"::text AS "batchId", "warehouseId"::text AS "warehouseId", "binId"::text AS "binId",
        "ownerType"::text AS "ownerType", "status"::text AS "status", "shipmentId"::text AS "shipmentId", "parentCode"
      FROM "warehouse_stock_units" WHERE "qrCode" = ANY(${[...new Set(codes)]}::text[]) ORDER BY "qrCode" FOR UPDATE`;
  }

  /**
   * D-75: the scanned AVAILABLE units become the shipment's RESERVED units, and as many other
   * RESERVED units of the shipment at the same position become AVAILABLE (status swap only; the
   * position quantities do not change). false = the shipment has too few reserved units there.
   */
  async swapReserved(
    tx: Tx,
    p: { batchId: string; warehouseId: string; binId: string | null; ownerType: string },
    codes: readonly string[],
    shipmentId: string,
  ): Promise<{ ok: boolean; parents: string[] }> {
    const others = await tx.$queryRaw<{ qrCode: string; parentCode: string | null }[]>`
      SELECT "qrCode", "parentCode" FROM "warehouse_stock_units"
      WHERE "batchId" = ${p.batchId}::uuid AND "warehouseId" = ${p.warehouseId}::uuid
        AND "binId" IS NOT DISTINCT FROM ${p.binId}::uuid AND "ownerType"::text = ${p.ownerType}
        AND "status" = 'RESERVED' AND "shipmentId" = ${shipmentId}::uuid AND NOT ("qrCode" = ANY(${[...codes]}::text[]))
      ORDER BY "seq" DESC LIMIT ${codes.length} FOR UPDATE`;
    if (others.length < codes.length) return { ok: false, parents: [] };
    const at = new Date();
    await tx.$executeRaw`UPDATE "warehouse_stock_units" SET "status" = 'RESERVED', "shipmentId" = ${shipmentId}::uuid, "lastEventAt" = ${at}
      WHERE "qrCode" = ANY(${[...codes]}::text[])`;
    await tx.$executeRaw`UPDATE "warehouse_stock_units" SET "status" = 'AVAILABLE', "shipmentId" = NULL, "lastEventAt" = ${at}
      WHERE "qrCode" = ANY(${others.map((o) => o.qrCode)}::text[])`;
    return {
      ok: true,
      parents: others.flatMap((o) => (o.parentCode === null ? [] : [o.parentCode])),
    };
  }
}
