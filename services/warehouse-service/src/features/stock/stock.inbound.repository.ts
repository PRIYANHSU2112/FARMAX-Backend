import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export interface CnLineRow {
  receiptId: string;
  lineNo: number;
  variantId: string;
  batchId: string;
  binId: string | null;
  qty: number;
  ownerType: 'SOR' | 'FARMX' | 'JIT';
  vendorId: string | null;
  pendingGrnQty: number;
  rejectedUnpostedQty: number;
  grnAcceptedQty: number | null;
}

export interface CnHeadRow {
  id: string;
  cnNo: string;
  warehouseId: string;
  vendorId: string | null;
  restockRequestId: string | null;
  receivingId: string | null;
  grnNo: string | null;
  voidedAt: Date | null;
  receivedAt: Date;
}

export interface UnpostedTotals {
  physical: number;
  pendingGrn: number;
  rejected: number;
  valueAmount: string;
  pricedUnits: number;
  sellingPricedUnits: number;
}

/** D-74 inbound accounting: CN lines (pending GRN / rejected unposted) + summary totals. */
export class StockInboundRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** D-78 C23: the newest consignment (not void) each batch came in on at a warehouse. */
  async latestCnOfBatches(warehouseId: string, batchIds: readonly string[]) {
    if (batchIds.length === 0) return [];
    return this.db.$queryRaw<
      {
        batchId: string;
        receiptId: string;
        cnNo: string;
        grnNo: string | null;
        receivingId: string | null;
      }[]
    >`
      SELECT DISTINCT ON (l."batchId") l."batchId", r."id" AS "receiptId", r."cnNo", r."grnNo", r."receivingId"
      FROM "warehouse_receipt_lines" l JOIN "warehouse_receipts" r ON r."id" = l."receiptId"
      WHERE l."batchId" = ANY(${[...new Set(batchIds)]}::uuid[]) AND r."warehouseId" = ${warehouseId}::uuid
        AND r."voidedAt" IS NULL
      ORDER BY l."batchId", r."receivedAt" DESC`;
  }

  /** D-78: the consignment a GRN number belongs to. */
  async idByGrnNo(grnNo: string): Promise<string | null> {
    const r = await this.db.wmsReceipt.findUnique({ where: { grnNo }, select: { id: true } });
    return r?.id ?? null;
  }

  async lockCn(tx: Tx, receiptId: string): Promise<{ head: CnHeadRow; lines: CnLineRow[] } | null> {
    const heads = await tx.$queryRaw<CnHeadRow[]>`
      SELECT "id", "cnNo", "warehouseId", "vendorId", "restockRequestId", "receivingId", "grnNo", "voidedAt", "receivedAt"
      FROM "warehouse_receipts" WHERE "id" = ${receiptId}::uuid FOR UPDATE`;
    const head = heads[0];
    if (head === undefined) return null;
    const lines = await tx.$queryRaw<CnLineRow[]>`
      SELECT "receiptId", "lineNo", "variantId", "batchId", "binId", "qty", "ownerType"::text AS "ownerType",
             "vendorId", "pendingGrnQty", "rejectedUnpostedQty", "grnAcceptedQty"
      FROM "warehouse_receipt_lines" WHERE "receiptId" = ${receiptId}::uuid
      ORDER BY "lineNo" FOR UPDATE`;
    return { head, lines };
  }

  /** CN lines of several receipts (no lock): inspection / verification / labels screens. */
  linesOf(receiptIds: readonly string[], tx?: Tx): Promise<CnLineRow[]> {
    if (receiptIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(
      () =>
        (tx ?? this.db).$queryRaw<CnLineRow[]>`
        SELECT "receiptId", "lineNo", "variantId", "batchId", "binId", "qty", "ownerType"::text AS "ownerType",
               "vendorId", "pendingGrnQty", "rejectedUnpostedQty", "grnAcceptedQty"
        FROM "warehouse_receipt_lines" WHERE "receiptId" = ANY(${[...receiptIds]}::uuid[])
        ORDER BY "receiptId", "lineNo"`,
    );
  }

  /** D-74 W8: receivings whose CNs brought this batch to this warehouse (release-check). */
  async receivingsOfBatch(warehouseId: string, batchId: string): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ receivingId: string }[]>`
      SELECT DISTINCT r."receivingId" FROM "warehouse_receipts" r
      JOIN "warehouse_receipt_lines" l ON l."receiptId" = r."id"
      WHERE l."batchId" = ${batchId}::uuid AND r."warehouseId" = ${warehouseId}::uuid
        AND r."receivingId" IS NOT NULL AND r."voidedAt" IS NULL`;
    return rows.map((r) => r.receivingId);
  }

  headsOf(receiptIds: readonly string[], tx?: Tx): Promise<CnHeadRow[]> {
    if (receiptIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(
      () =>
        (tx ?? this.db).$queryRaw<CnHeadRow[]>`
        SELECT "id", "cnNo", "warehouseId", "vendorId", "restockRequestId", "receivingId", "grnNo", "voidedAt", "receivedAt"
        FROM "warehouse_receipts" WHERE "id" = ANY(${[...receiptIds]}::uuid[]) ORDER BY "cnNo"`,
    );
  }

  async setLine(
    tx: Tx,
    receiptId: string,
    lineNo: number,
    d: { pending?: number; rejected?: number; grnAcceptedQty?: number },
  ): Promise<void> {
    await tx.wmsReceiptLine.update({
      where: { receiptId_lineNo: { receiptId, lineNo } },
      data: {
        ...(d.pending === undefined ? {} : { pendingGrnQty: { increment: d.pending } }),
        ...(d.rejected === undefined ? {} : { rejectedUnpostedQty: { increment: d.rejected } }),
        ...(d.grnAcceptedQty === undefined ? {} : { grnAcceptedQty: d.grnAcceptedQty }),
      },
      select: { lineNo: true },
    });
  }

  async setHead(tx: Tx, id: string, data: Prisma.WmsReceiptUncheckedUpdateInput): Promise<void> {
    await tx.wmsReceipt.update({ where: { id }, data, select: { id: true } });
  }

  /** SKU-level unposted columns (the engine already holds the summary row lock in this tx). */
  async bumpSummary(
    tx: Tx,
    warehouseId: string,
    variantId: string,
    pending: number,
    rejected: number,
  ): Promise<void> {
    if (pending === 0 && rejected === 0) return;
    await tx.$executeRaw`
      UPDATE "warehouse_stock_summary"
         SET "pendingGrnQty" = "pendingGrnQty" + ${pending}, "rejectedUnpostedQty" = "rejectedUnpostedQty" + ${rejected}
       WHERE "warehouseId" = ${warehouseId}::uuid AND "variantId" = ${variantId}::uuid`;
  }

  /** Σ pending GRN of a batch at a warehouse (read AFTER the positions are locked). */
  async pendingGrn(tx: Tx | null, warehouseId: string, batchId: string): Promise<number> {
    const rows = await (tx ?? this.db).$queryRaw<{ n: number }[]>`
      SELECT COALESCE(SUM(l."pendingGrnQty"), 0)::int AS "n"
      FROM "warehouse_receipt_lines" l JOIN "warehouse_receipts" r ON r."id" = l."receiptId"
      WHERE l."batchId" = ${batchId}::uuid AND l."pendingGrnQty" > 0 AND r."warehouseId" = ${warehouseId}::uuid`;
    return rows[0]?.n ?? 0;
  }

  /** GRN-posted CN lines of a batch here that accepted stock (local-release condition). */
  async postedAccepted(warehouseId: string, batchId: string): Promise<number> {
    const rows = await this.db.$queryRaw<{ n: number }[]>`
      SELECT COALESCE(SUM(l."grnAcceptedQty"), 0)::int AS "n"
      FROM "warehouse_receipt_lines" l JOIN "warehouse_receipts" r ON r."id" = l."receiptId"
      WHERE l."batchId" = ${batchId}::uuid AND r."warehouseId" = ${warehouseId}::uuid AND r."grnNo" IS NOT NULL`;
    return rows[0]?.n ?? 0;
  }

  /** Physical / unposted / value over the summary (warehouses in scope, or one). */
  async totals(warehouseIds: 'ALL' | readonly string[]): Promise<UnpostedTotals> {
    const where =
      warehouseIds === 'ALL'
        ? Prisma.empty
        : Prisma.sql`WHERE s."warehouseId" = ANY(${[...warehouseIds]}::uuid[])`;
    const rows = await this.db.$queryRaw<
      {
        physical: bigint;
        pending: bigint;
        rejected: bigint;
        value: Prisma.Decimal | null;
        priced: bigint;
        selling: bigint;
      }[]
    >(Prisma.sql`
      SELECT COALESCE(SUM(t."phys"), 0) AS "physical",
             COALESCE(SUM(s."pendingGrnQty"), 0) AS "pending",
             COALESCE(SUM(s."rejectedUnpostedQty"), 0) AS "rejected",
             COALESCE(SUM(t."phys" * COALESCE(v."sellingPrice", v."mrp")), 0) AS "value",
             COALESCE(SUM(t."phys") FILTER (WHERE COALESCE(v."sellingPrice", v."mrp") IS NOT NULL), 0) AS "priced",
             COALESCE(SUM(t."phys") FILTER (WHERE v."sellingPrice" IS NOT NULL), 0) AS "selling"
      FROM "warehouse_stock_summary" s
      CROSS JOIN LATERAL (SELECT (s."qcHold" + s."available" + s."reserved" + s."picked" + s."packed"
             + s."quarantined" + s."damaged" + s."expired" + s."returned") AS "phys") t
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = s."variantId"
      ${where}`);
    const r = rows[0];
    return {
      physical: Number(r?.physical ?? 0),
      pendingGrn: Number(r?.pending ?? 0),
      rejected: Number(r?.rejected ?? 0),
      valueAmount: (r?.value ?? new Prisma.Decimal(0)).toFixed(2),
      pricedUnits: Number(r?.priced ?? 0),
      sellingPricedUnits: Number(r?.selling ?? 0),
    };
  }

  /** Units still waiting in count adjustments (maker-checker). */
  async pendingAdjustmentUnits(warehouseIds: 'ALL' | readonly string[]): Promise<number> {
    const rows = await this.db.$queryRaw<{ n: bigint }[]>(Prisma.sql`
      SELECT COALESCE(SUM("totalUnits"), 0) AS "n" FROM "warehouse_stock_adjustments"
      WHERE "status" = 'PENDING_APPROVAL' ${
        warehouseIds === 'ALL'
          ? Prisma.empty
          : Prisma.sql`AND "warehouseId" = ANY(${[...warehouseIds]}::uuid[])`
      }`);
    return Number(rows[0]?.n ?? 0);
  }

  /** Ledger totals of one IST day (inbound / outbound / adjustments) for the reconciliation card. */
  async dayFlows(warehouseIds: 'ALL' | readonly string[], from: Date, to: Date) {
    const rows = await this.db.$queryRaw<{ inbound: bigint; outbound: bigint; adjust: bigint }[]>(
      Prisma.sql`
      SELECT COALESCE(SUM("qty") FILTER (WHERE "type" IN ('RECEIPT','TRANSFER_IN','RETURN','OPENING')), 0) AS "inbound",
             COALESCE(SUM("qty") FILTER (WHERE "type" IN ('ISSUE','TRANSFER_OUT','WRITE_OFF','RECEIPT_VOID','VENDOR_RETURN')), 0) AS "outbound",
             COALESCE(SUM(CASE WHEN "type" = 'ADJUSTMENT' THEN
               (CASE WHEN "toStatus" IS NULL THEN -"qty" WHEN "fromStatus" IS NULL THEN "qty" ELSE 0 END) END), 0) AS "adjust"
      FROM "warehouse_stock_movements"
      WHERE "createdAt" >= ${from} AND "createdAt" < ${to} ${
        warehouseIds === 'ALL'
          ? Prisma.empty
          : Prisma.sql`AND "warehouseId" = ANY(${[...warehouseIds]}::uuid[])`
      }`,
    );
    const r = rows[0];
    return {
      inbound: Number(r?.inbound ?? 0),
      outbound: Number(r?.outbound ?? 0),
      adjustments: Number(r?.adjust ?? 0),
    };
  }

  /** Receivings with CN lines still waiting for a GRN (drill-down), oldest first. */
  unposted(
    warehouseIds: 'ALL' | readonly string[],
    q: { after?: [string, string]; limit: number },
  ) {
    return withPrismaErrors(() =>
      this.db.$queryRaw<
        {
          id: string;
          cnNo: string;
          warehouseId: string;
          vendorId: string | null;
          receivingId: string | null;
          receivedAt: Date;
          pending: number;
          rejected: number;
        }[]
      >(Prisma.sql`
        SELECT r."id", r."cnNo", r."warehouseId", r."vendorId", r."receivingId", r."receivedAt",
               SUM(l."pendingGrnQty")::int AS "pending", SUM(l."rejectedUnpostedQty")::int AS "rejected"
        FROM "warehouse_receipts" r JOIN "warehouse_receipt_lines" l ON l."receiptId" = r."id"
        WHERE r."voidedAt" IS NULL AND (l."pendingGrnQty" > 0 OR l."rejectedUnpostedQty" > 0)
        ${
          warehouseIds === 'ALL'
            ? Prisma.empty
            : Prisma.sql`AND r."warehouseId" = ANY(${[...warehouseIds]}::uuid[])`
        }
        ${
          q.after === undefined
            ? Prisma.empty
            : Prisma.sql`AND (r."receivedAt", r."id") > (${new Date(q.after[0])}, ${q.after[1]}::uuid)`
        }
        GROUP BY r."id" ORDER BY r."receivedAt", r."id" LIMIT ${q.limit + 1}`),
    );
  }

  /** Stock units of a batch at a warehouse (void refuses once labels exist). */
  async unitCount(tx: Tx, warehouseId: string, batchId: string): Promise<number> {
    return tx.wmsStockUnit.count({ where: { warehouseId, batchId } });
  }
}
