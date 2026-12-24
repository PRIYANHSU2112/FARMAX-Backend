import type { SlaRow } from '@farmx/common/metrics';
import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';

import { type InboxFilter, type InboxRow, inboxSql } from '../approvals/index.js';
import type { Cradle } from '@fastify/awilix';
import { uuidv7 } from '../../adapters/uuid.js';
import {
  type Column,
  DOC_COLUMN,
  type DocKind,
  type OwnerType,
  type Quantities,
  type StockStatus,
  isVendorOwned,
} from './stock.rules.js';

type Db = Cradle['db'];

export interface PositionDims {
  warehouseId: string;
  variantId: string;
  batchId: string;
  binId: string | null;
  ownerType: OwnerType;
  vendorId: string | null;
}

/** Units moved by one statement + the parent labels (CASE / CARTON / PALLET) they sit in. */
export interface MovedUnits {
  n: number;
  parents: string[];
}

const movedUnits = async (tx: Tx, update: Prisma.Sql): Promise<MovedUnits> => {
  const r = await tx.$queryRaw<MovedUnits[]>`
    WITH m AS (${update} RETURNING "parentCode")
    SELECT count(*)::int AS "n",
      coalesce(array_agg(DISTINCT "parentCode") FILTER (WHERE "parentCode" IS NOT NULL), '{}') AS "parents"
    FROM m`;
  return r[0] ?? { n: 0, parents: [] };
};

export interface PositionRow extends PositionDims, Quantities {
  id: string;
  expiryDate: Date | null;
  receivedAt: Date;
  reviewFields: string[];
  version: number;
}

export interface MovementInsert {
  warehouseId: string;
  variantId: string;
  batchId: string;
  binId: string | null;
  fromBinId?: string | null;
  ownerType: OwnerType;
  type: Prisma.WmsStockMovementCreateManyInput['type'];
  fromStatus: StockStatus | null;
  toStatus: StockStatus | null;
  qty: number;
  sellableDelta: number;
  damagedDelta: number;
  refType: string;
  refId: string | null;
  refNo: string | null;
  reason: string | null;
  actorUserId: string | null;
  requestId: string | null;
}

export const BATCH = {
  id: true,
  variantId: true,
  batchNo: true,
  mfgDate: true,
  expiryDate: true,
  vendorId: true,
  coaRef: true,
  coaMediaKey: true,
  certificateStatus: true,
  qualityNote: true,
  isOpening: true,
  serialized: true,
  qualityBlocked: true,
  qualityVersion: true,
  qualityState: true,
  createdAt: true,
} as const satisfies Prisma.WmsBatchSelect;
export type BatchRow = Prisma.WmsBatchGetPayload<{ select: typeof BATCH }>;

export const VARIANT = {
  variantId: true,
  productId: true,
  sku: true,
  name: true,
  variantName: true,
  brandId: true,
  brandName: true,
  categoryId: true,
  categoryPath: true,
  rootCategoryId: true,
  packLabel: true,
  weightGrams: true,
  temperatureClass: true,
  shelfLifeMonths: true,
  imageUrl: true,
  isPrescriptionRequired: true,
  drugSchedule: true,
  isAntimicrobial: true,
  hazardClass: true,
  isActive: true,
  version: true,
  barcode: true,
  hsnCode: true,
  gstRate: true,
  mrp: true,
  sellingPrice: true,
  manufacturerName: true,
  lengthMm: true,
  widthMm: true,
  heightMm: true,
} as const satisfies Prisma.WmsVariantProjectionSelect;
export type VariantRow = Prisma.WmsVariantProjectionGetPayload<{ select: typeof VARIANT }>;

const POSITION_COLS = `"id","warehouseId","variantId","batchId","binId","ownerType","vendorId","qcHold","available","reserved","picked","packed","quarantined","damaged","expired","returned","expiryDate","receivedAt","reviewFields","version"`;

/** Only place that touches the stock tables (positions, summary, ledger, units, batches …). */
export class StockRepository {
  private readonly db: Db;

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** D-76 #74: stock adjustments (always maker-checker: entered = requested, decided = applied or rejected). */
  async adjustmentSlaRows(
    scope: 'ALL' | readonly string[],
    gte: Date,
    lt: Date,
  ): Promise<SlaRow[]> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsStockAdjustment.findMany({
        where: {
          ...(scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } }),
          OR: [{ status: 'PENDING_APPROVAL' }, { createdAt: { gte, lt } }],
        },
        select: { createdAt: true, decidedAt: true },
      }),
    );
    return rows.map((r) => ({ enteredAt: r.createdAt, decidedAt: r.decidedAt }));
  }

  /** D-76 #74: status-rule proposals (entered = proposed, decided = approved or rejected). */
  async proposalSlaRows(gte: Date, lt: Date): Promise<SlaRow[]> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsTransitionProposal.findMany({
        where: {
          OR: [{ status: 'PENDING' }, { createdAt: { gte, lt } }],
        },
        select: { createdAt: true, decidedAt: true },
      }),
    );
    return rows.map((r) => ({ enteredAt: r.createdAt, decidedAt: r.decidedAt }));
  }

  // ── settings / sequences ──

  settings(keys: readonly string[], scope = 'GLOBAL', tx?: Tx) {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsSetting.findMany({
        where: { key: { in: [...keys] }, scope: { in: [scope, 'GLOBAL'] } },
        select: { key: true, scope: true, value: true, version: true, updatedAt: true },
      }),
    );
  }

  async setSetting(tx: Tx, key: string, value: unknown, userId: string | null, scope = 'GLOBAL') {
    await tx.wmsSetting.upsert({
      where: { key_scope: { key, scope } },
      create: { key, scope, value: value as Prisma.InputJsonValue, updatedByUserId: userId },
      update: {
        value: value as Prisma.InputJsonValue,
        updatedByUserId: userId,
        version: { increment: 1 },
      },
      select: { key: true },
    });
  }

  /** Next number of a document sequence (row lock on the counter). */
  async nextSeq(tx: Tx, kind: string, period: number): Promise<number> {
    const rows = await tx.$queryRaw<{ last: number }[]>`
      INSERT INTO "warehouse_sequences" ("kind", "period", "last") VALUES (${kind}, ${period}, 1)
      ON CONFLICT ("kind", "period") DO UPDATE SET "last" = "warehouse_sequences"."last" + 1
      RETURNING "last"`;
    return rows[0]?.last ?? 1;
  }

  /**
   * Next number of a series that no document has yet. Rows written without the counter (imports,
   * demo data) leave it behind; it then jumps past the highest stored number. Safe under
   * concurrency: `nextSeq` keeps the counter row locked until the transaction ends.
   */
  async nextFreeDocNo(
    tx: Tx,
    kind: DocKind,
    period: number,
    format: (n: number) => string,
  ): Promise<string> {
    const no = format(await this.nextSeq(tx, kind, period));
    const at = DOC_COLUMN[kind];
    if (at === null) return no;
    const table = Prisma.raw(`"${at[0]}"`);
    const column = Prisma.raw(`"${at[1]}"`);
    const taken = await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM ${table} WHERE ${column} = ${no} LIMIT 1`;
    if (taken.length === 0) return no;
    const prefix = no.slice(0, no.lastIndexOf('-') + 1);
    const rows = await tx.$queryRaw<{ last: number }[]>`
      UPDATE "warehouse_sequences" SET "last" = GREATEST("last", (
        SELECT COALESCE(MAX(substring(${column} FROM '^[A-Z]+-[0-9]+-([0-9]{1,9})$')::int), 0)
        FROM ${table} WHERE starts_with(${column}, ${prefix})
      )) + 1
      WHERE "kind" = ${kind} AND "period" = ${period}
      RETURNING "last"`;
    const next = rows[0];
    if (next === undefined) throw new Error(`no counter row for ${kind} ${String(period)}`);
    return format(next.last);
  }

  // ── variant projection ──

  /** D-78: variants under a category (any level of its path), for list filters. Capped. */
  async variantIdsInCategory(categoryId: string): Promise<string[]> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsVariantProjection.findMany({
        where: { categoryPath: { has: categoryId } },
        select: { variantId: true },
        take: 5_000,
      }),
    );
    return rows.map((r) => r.variantId);
  }
  variants(ids: readonly string[], tx?: Tx): Promise<VariantRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsVariantProjection.findMany({
        where: { variantId: { in: [...new Set(ids)] } },
        select: VARIANT,
      }),
    );
  }

  /** Version-guarded upsert (older or duplicate facts are ignored). */
  async upsertVariant(
    tx: Tx,
    row: Omit<Prisma.WmsVariantProjectionUncheckedCreateInput, 'updatedAt'>,
  ): Promise<void> {
    const current = await tx.wmsVariantProjection.findUnique({
      where: { variantId: row.variantId },
      select: { version: true },
    });
    if (current !== null && current.version >= BigInt(row.version ?? -1)) return;
    await tx.wmsVariantProjection.upsert({
      where: { variantId: row.variantId },
      create: row,
      update: row,
      select: { variantId: true },
    });
  }

  /** D-74: newest selling price only (sequence-guarded); unknown variants are skipped. */
  async setSellingPrice(tx: Tx, variantId: string, price: string, sequence: number): Promise<void> {
    await tx.wmsVariantProjection.updateMany({
      where: { variantId, priceSequence: { lt: BigInt(sequence) } },
      data: { sellingPrice: price, priceSequence: BigInt(sequence) },
    });
  }

  async deactivateVariant(tx: Tx, variantId: string, version: number): Promise<void> {
    await tx.wmsVariantProjection.updateMany({
      where: { variantId, version: { lt: BigInt(version) } },
      data: { isActive: false, version: BigInt(version) },
    });
  }

  searchVariants(q: string, limit: number): Promise<VariantRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsVariantProjection.findMany({
        where: { searchText: { contains: q.toLowerCase() } },
        select: VARIANT,
        orderBy: { sku: 'asc' },
        take: limit,
      }),
    );
  }

  /** D-74 scan resolution: exact barcode (any GTIN form) or SKU. */
  variantByCode(barcodes: readonly string[], sku: string): Promise<VariantRow | null> {
    return withPrismaErrors(() =>
      this.db.wmsVariantProjection.findFirst({
        where: { OR: [{ barcode: { in: [...barcodes] } }, { sku }] },
        select: VARIANT,
      }),
    );
  }

  // ── batches ──

  batch(id: string, tx?: Tx): Promise<BatchRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsBatch.findUnique({ where: { id }, select: BATCH }),
    );
  }

  batches(ids: readonly string[], tx?: Tx): Promise<BatchRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsBatch.findMany({
        where: { id: { in: [...new Set(ids)] } },
        select: BATCH,
      }),
    );
  }

  /** D-74: batch ids by number (any SKU; numbers are stored upper-cased). */
  async batchIdsByNo(batchNo: string): Promise<string[]> {
    const rows = await this.db.wmsBatch.findMany({
      where: { batchNo },
      select: { id: true },
      take: 50,
    });
    return rows.map((r) => r.id);
  }

  batchByNo(variantId: string, batchNo: string, tx?: Tx): Promise<BatchRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsBatch.findUnique({
        where: { variantId_batchNo: { variantId, batchNo } },
        select: BATCH,
      }),
    );
  }

  async createBatch(tx: Tx, data: Prisma.WmsBatchUncheckedCreateInput): Promise<BatchRow> {
    return tx.wmsBatch.create({ data, select: BATCH });
  }

  async updateBatch(tx: Tx, id: string, data: Prisma.WmsBatchUncheckedUpdateInput) {
    return tx.wmsBatch.update({ where: { id }, data, select: BATCH });
  }

  // ── positions ──

  /** Id of the position with these dimensions (created empty when missing). */
  async ensurePosition(
    tx: Tx,
    d: PositionDims,
    extra: { expiryDate: Date | null; reviewFields?: string[] },
  ): Promise<string> {
    await tx.$executeRaw`
      INSERT INTO "warehouse_stock_positions"
        ("id", "warehouseId", "variantId", "batchId", "binId", "ownerType", "vendorId",
         "expiryDate", "reviewFields", "receivedAt", "firstReceivedAt", "challanDate", "updatedAt")
      VALUES (${uuidv7()}::uuid, ${d.warehouseId}::uuid, ${d.variantId}::uuid, ${d.batchId}::uuid,
        ${d.binId}::uuid, ${d.ownerType}::"WmsOwnerType", ${d.vendorId}::uuid,
        ${extra.expiryDate}::date, ${extra.reviewFields ?? []}::text[], now(),
        -- D-77: the batch's earliest receipt (same owner / vendor) survives putaway and transfers
        COALESCE((SELECT MIN(f."firstReceivedAt") FROM "warehouse_stock_positions" f
          WHERE f."batchId" = ${d.batchId}::uuid AND f."ownerType" = ${d.ownerType}::"WmsOwnerType"
            AND f."vendorId" IS NOT DISTINCT FROM ${d.vendorId}::uuid), now()),
        -- D-84: so does the vendor's challan date (goods without one count from today)
        CASE WHEN ${isVendorOwned(d.ownerType)}::boolean THEN COALESCE((SELECT MIN(f."challanDate") FROM "warehouse_stock_positions" f
          WHERE f."batchId" = ${d.batchId}::uuid AND f."ownerType" = ${d.ownerType}::"WmsOwnerType"
            AND f."vendorId" IS NOT DISTINCT FROM ${d.vendorId}::uuid), (now() AT TIME ZONE 'Asia/Kolkata')::date) END,
        now())
      ON CONFLICT ("warehouseId", "batchId", "binId", "ownerType", "vendorId") DO NOTHING`;
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "warehouse_stock_positions"
      WHERE "warehouseId" = ${d.warehouseId}::uuid AND "batchId" = ${d.batchId}::uuid
        AND "binId" IS NOT DISTINCT FROM ${d.binId}::uuid
        AND "ownerType" = ${d.ownerType}::"WmsOwnerType"
        AND "vendorId" IS NOT DISTINCT FROM ${d.vendorId}::uuid`;
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('position upsert returned no row');
    return id;
  }

  /** D-84: is anything of this vendor's batch still in a warehouse? */
  async hasStock(tx: Tx, b: { batchId: string; ownerType: OwnerType; vendorId: string }) {
    const rows = await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM "warehouse_stock_positions"
      WHERE "batchId" = ${b.batchId}::uuid AND "ownerType" = ${b.ownerType}::"WmsOwnerType"
        AND "vendorId" = ${b.vendorId}::uuid
        AND ("qcHold" + "available" + "reserved" + "picked" + "packed" + "quarantined" + "damaged" + "expired" + "returned") > 0
      LIMIT 1`;
    return rows.length > 0;
  }

  /** D-84: a new consignment of a batch that had none left: its six months start on this challan. */
  startClock(
    tx: Tx,
    b: { batchId: string; ownerType: OwnerType; vendorId: string },
    challanDate: Date,
  ) {
    return tx.wmsStockPosition.updateMany({
      where: { batchId: b.batchId, ownerType: b.ownerType, vendorId: b.vendorId },
      data: { challanDate },
    });
  }

  /** Row locks in id order (no deadlocks between concurrent commands). */
  lockPositions(tx: Tx, ids: readonly string[]): Promise<PositionRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return tx.$queryRaw<PositionRow[]>(
      Prisma.sql`SELECT ${Prisma.raw(POSITION_COLS)} FROM "warehouse_stock_positions"
        WHERE "id" = ANY(${[...new Set(ids)]}::uuid[]) ORDER BY "id" FOR UPDATE`,
    );
  }

  position(id: string, tx?: Tx): Promise<PositionRow | null> {
    return withPrismaErrors(
      () =>
        (tx ?? this.db).wmsStockPosition.findUnique({
          where: { id },
        }) as Promise<PositionRow | null>,
    );
  }

  /** D-74: positions of a batch at a warehouse in one bin (null = unbinned), unlocked. */
  positionsAt(warehouseId: string, batchId: string, binId?: string | null): Promise<PositionRow[]> {
    return this.db.$queryRaw<PositionRow[]>(
      Prisma.sql`SELECT ${Prisma.raw(POSITION_COLS)} FROM "warehouse_stock_positions"
        WHERE "warehouseId" = ${warehouseId}::uuid AND "batchId" = ${batchId}::uuid
          ${binId === undefined ? Prisma.empty : Prisma.sql`AND "binId" IS NOT DISTINCT FROM ${binId}::uuid`} ORDER BY "id"`,
    );
  }

  /** Positions of a batch at a warehouse (optionally one bin), locked. */
  /** D-77 W10: stock in a room (bins of the zone) per batch × bin: available and on hand. */
  /** D-78 C22: units on hand per zone. */
  async zoneUnits(zoneIds: readonly string[]): Promise<Map<string, number>> {
    if (zoneIds.length === 0) return new Map();
    const rows = await this.db.$queryRaw<{ zoneId: string; units: number }[]>`
      SELECT b."zoneId", sum(p."qcHold" + p."available" + p."reserved" + p."picked" + p."packed" + p."quarantined" + p."damaged" + p."expired" + p."returned")::int AS "units"
      FROM "warehouse_stock_positions" p JOIN "warehouse_bins" b ON b."id" = p."binId"
      WHERE b."zoneId" = ANY(${[...zoneIds]}::uuid[])
      GROUP BY 1`;
    return new Map(rows.map((r) => [r.zoneId, r.units]));
  }

  zoneStock(zoneId: string, tx?: Tx) {
    return (tx ?? this.db).$queryRaw<
      { batchId: string; binId: string; warehouseId: string; available: number; onHand: number }[]
    >`
      SELECT p."batchId", p."binId", p."warehouseId", sum(p."available")::int AS "available",
        sum(p."qcHold" + p."available" + p."reserved" + p."picked" + p."packed" + p."quarantined" + p."damaged" + p."expired" + p."returned")::int AS "onHand"
      FROM "warehouse_stock_positions" p JOIN "warehouse_bins" b ON b."id" = p."binId"
      WHERE b."zoneId" = ${zoneId}::uuid
      GROUP BY 1, 2, 3
      HAVING sum(p."qcHold" + p."available" + p."reserved" + p."picked" + p."packed" + p."quarantined" + p."damaged" + p."expired" + p."returned") > 0`;
  }

  async lockBatchPositions(
    tx: Tx,
    warehouseId: string,
    batchId: string,
    binId?: string | null,
  ): Promise<PositionRow[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT "id" FROM "warehouse_stock_positions"
        WHERE "warehouseId" = ${warehouseId}::uuid AND "batchId" = ${batchId}::uuid
        ${binId === undefined ? Prisma.empty : Prisma.sql`AND "binId" IS NOT DISTINCT FROM ${binId}::uuid`}`,
    );
    return this.lockPositions(
      tx,
      rows.map((r) => r.id),
    );
  }

  async applyPosition(tx: Tx, id: string, delta: Partial<Record<Column, number>>): Promise<void> {
    const data: Record<string, unknown> = { version: { increment: 1 } };
    for (const [col, n] of Object.entries(delta)) if (n !== 0) data[col] = { increment: n };
    await tx.wmsStockPosition.update({ where: { id }, data, select: { id: true } });
  }

  async setReviewFields(tx: Tx, id: string, fields: string[]): Promise<void> {
    await tx.wmsStockPosition.update({
      where: { id },
      data: { reviewFields: fields },
      select: { id: true },
    });
  }

  /**
   * Summary deltas: create the empty row first (ON CONFLICT DO NOTHING), then increment, so the
   * CHECK (≥ 0) never sees a negative INSERT candidate and concurrent first writes cannot clash.
   */
  async applySummary(
    tx: Tx,
    warehouseId: string,
    variantId: string,
    delta: Partial<Record<Column, number>>,
    expiryUnknownDelta: number,
  ): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO "warehouse_stock_summary" ("warehouseId", "variantId", "updatedAt")
      VALUES (${warehouseId}::uuid, ${variantId}::uuid, now())
      ON CONFLICT ("warehouseId", "variantId") DO NOTHING`;
    const data: Record<string, unknown> = { lastMovementAt: new Date() };
    for (const [col, n] of Object.entries(delta)) if (n !== 0) data[col] = { increment: n };
    if (expiryUnknownDelta !== 0) data.expiryUnknown = { increment: expiryUnknownDelta };
    await tx.wmsStockSummary.update({
      where: { warehouseId_variantId: { warehouseId, variantId } },
      data,
      select: { warehouseId: true },
    });
  }

  async insertMovements(tx: Tx, rows: readonly MovementInsert[]): Promise<void> {
    if (rows.length === 0) return;
    await tx.wmsStockMovement.createMany({ data: rows.map((r) => ({ ...r })) });
  }

  // ── unit QR (serialized batches) ──

  /** Another SKU already uses this batch number (QR codes then carry the SKU). */
  async batchNoShared(tx: Tx, batchNo: string, variantId: string): Promise<boolean> {
    const n = await tx.wmsBatch.count({ where: { batchNo, variantId: { not: variantId } } });
    return n > 0;
  }

  async maxUnitSeq(tx: Tx, batchId: string): Promise<number> {
    const rows = await tx.$queryRaw<{ max: number | null }[]>`
      SELECT max("seq") AS "max" FROM "warehouse_stock_units" WHERE "batchId" = ${batchId}::uuid`;
    return rows[0]?.max ?? 0;
  }

  async countUnits(batchId: string, warehouseId: string, tx?: Tx): Promise<number> {
    return (tx ?? this.db).wmsStockUnit.count({ where: { batchId, warehouseId } });
  }

  /** New unit rows `prefix + seq` for seq in [from, from + qty). */
  async generateUnits(
    tx: Tx,
    u: {
      prefix: string;
      from: number;
      qty: number;
      batchId: string;
      variantId: string;
      warehouseId: string;
      binId: string | null;
      ownerType: OwnerType;
      status: StockStatus;
    },
  ): Promise<void> {
    if (u.qty <= 0) return;
    await tx.$executeRaw`
      INSERT INTO "warehouse_stock_units"
        ("qrCode", "batchId", "variantId", "warehouseId", "binId", "status", "seq", "ownerType",
         "generatedAt", "lastEventAt")
      SELECT ${u.prefix} || lpad(g::text, GREATEST(4, length(g::text)), '0'),
        ${u.batchId}::uuid, ${u.variantId}::uuid, ${u.warehouseId}::uuid, ${u.binId}::uuid,
        ${u.status}::"WmsStockStatus", g, ${u.ownerType}::"WmsOwnerType", now(), now()
      FROM generate_series(${u.from}::int, ${u.from + u.qty - 1}::int) AS g`;
  }

  /** D-74: open count freezes on these bins (partial unique index on binId WHERE releasedAt IS NULL). */
  openFreezes(
    tx: Tx,
    binIds: readonly string[],
  ): Promise<{ binId: string; countTaskId: string }[]> {
    if (binIds.length === 0) return Promise.resolve([]);
    return tx.$queryRaw<{ binId: string; countTaskId: string }[]>`
      SELECT "binId", "countTaskId" FROM "warehouse_bin_freezes"
      WHERE "binId" = ANY(${[...new Set(binIds)]}::uuid[]) AND "releasedAt" IS NULL`;
  }

  /**
   * D-74: move exactly these unit codes (scanned units) when they sit in the source position with
   * the source status; returns how many moved (the caller checks it equals the count).
   */
  moveUnitsExact(
    tx: Tx,
    u: {
      codes: readonly string[];
      batchId: string;
      warehouseId: string | null;
      binId: string | null;
      ownerType: OwnerType;
      from: StockStatus;
      to: StockStatus;
      toWarehouseId: string | null;
      toBinId: string | null;
      toOwnerType: OwnerType;
      shipmentId?: string | null;
    },
  ): Promise<MovedUnits> {
    return movedUnits(
      tx,
      Prisma.sql`
      UPDATE "warehouse_stock_units" SET "status" = ${u.to}::"WmsStockStatus",
        "warehouseId" = ${u.toWarehouseId}::uuid, "binId" = ${u.toBinId}::uuid,
        "ownerType" = ${u.toOwnerType}::"WmsOwnerType",
        "shipmentId" = COALESCE(${u.shipmentId ?? null}::uuid, "shipmentId"), "lastEventAt" = now()
      WHERE "qrCode" = ANY(${[...new Set(u.codes)]}::text[])
        AND "batchId" = ${u.batchId}::uuid
        AND "warehouseId" IS NOT DISTINCT FROM ${u.warehouseId}::uuid
        AND "binId" IS NOT DISTINCT FROM ${u.binId}::uuid
        AND "ownerType" = ${u.ownerType}::"WmsOwnerType" AND "status" = ${u.from}::"WmsStockStatus"`,
    );
  }

  /** Move `qty` units (lowest seq first) of one position + status; returns how many moved. */
  moveUnits(
    tx: Tx,
    u: {
      batchId: string;
      warehouseId: string | null;
      binId: string | null;
      ownerType: OwnerType;
      from: StockStatus;
      to: StockStatus;
      qty: number;
      toWarehouseId: string | null;
      toBinId: string | null;
      toOwnerType: OwnerType;
      shipmentId?: string | null;
    },
  ): Promise<MovedUnits> {
    return movedUnits(
      tx,
      Prisma.sql`
      UPDATE "warehouse_stock_units" SET "status" = ${u.to}::"WmsStockStatus",
        "warehouseId" = ${u.toWarehouseId}::uuid, "binId" = ${u.toBinId}::uuid,
        "ownerType" = ${u.toOwnerType}::"WmsOwnerType",
        "shipmentId" = COALESCE(${u.shipmentId ?? null}::uuid, "shipmentId"), "lastEventAt" = now()
      WHERE "qrCode" IN (
        SELECT "qrCode" FROM "warehouse_stock_units"
        WHERE "batchId" = ${u.batchId}::uuid
          AND "warehouseId" IS NOT DISTINCT FROM ${u.warehouseId}::uuid
          AND "binId" IS NOT DISTINCT FROM ${u.binId}::uuid
          AND "ownerType" = ${u.ownerType}::"WmsOwnerType" AND "status" = ${u.from}::"WmsStockStatus"
        ORDER BY "seq" LIMIT ${u.qty} FOR UPDATE)`,
    );
  }

  positionsByIds(ids: readonly string[]): Promise<PositionRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(
      () =>
        this.db.wmsStockPosition.findMany({ where: { id: { in: [...new Set(ids)] } } }) as Promise<
          PositionRow[]
        >,
    );
  }

  /** Positions of a SKU with AVAILABLE stock at a warehouse, locked in id order (no deadlocks). D-60: quality-blocked batches are never allocated. */
  lockAvailable(tx: Tx, warehouseId: string, variantId: string): Promise<PositionRow[]> {
    // D-74 §11: FEFO allocation skips bins frozen for a cycle count.
    return tx.$queryRaw<PositionRow[]>(
      Prisma.sql`SELECT ${Prisma.raw(POSITION_COLS)} FROM "warehouse_stock_positions" p
        WHERE p."warehouseId" = ${warehouseId}::uuid AND p."variantId" = ${variantId}::uuid AND p."available" > 0
          AND p."batchId" NOT IN (SELECT "id" FROM "warehouse_batches" WHERE "qualityBlocked")
          AND (p."binId" IS NULL OR NOT EXISTS (SELECT 1 FROM "warehouse_bin_freezes" f
                WHERE f."binId" = p."binId" AND f."releasedAt" IS NULL))
        ORDER BY p."id" FOR UPDATE`,
    );
  }

  positionsInBins(binIds: readonly string[]): Promise<PositionRow[]> {
    if (binIds.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw<PositionRow[]>(
      Prisma.sql`SELECT ${Prisma.raw(POSITION_COLS)} FROM "warehouse_stock_positions"
        WHERE "binId" = ANY(${[...new Set(binIds)]}::uuid[]) ORDER BY "id"`,
    );
  }

  /** D-74 count freeze: every position in these bins, locked in id order (after the bin locks). */
  lockInBins(tx: Tx, binIds: readonly string[]): Promise<PositionRow[]> {
    if (binIds.length === 0) return Promise.resolve([]);
    return tx.$queryRaw<PositionRow[]>(
      Prisma.sql`SELECT ${Prisma.raw(POSITION_COLS)} FROM "warehouse_stock_positions"
        WHERE "binId" = ANY(${[...new Set(binIds)]}::uuid[]) ORDER BY "id" FOR UPDATE`,
    );
  }

  /** Lots with AVAILABLE stock of some SKUs at a warehouse, FEFO order (W3.05 lot table). */
  lots(warehouseId: string, variantIds: readonly string[], tx?: Tx) {
    if (variantIds.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).$queryRaw<
      {
        positionId: string;
        variantId: string;
        batchId: string;
        binId: string | null;
        ownerType: OwnerType;
        vendorId: string | null;
        available: number;
        expiryDate: Date | null;
        receivedAt: Date;
        batchNo: string;
        mfgDate: Date | null;
        certificateStatus: string;
        isOpening: boolean;
        reviewFields: string[];
      }[]
    >`
      SELECT p."id" AS "positionId", p."variantId", p."batchId", p."binId", p."ownerType", p."vendorId",
        p."available", p."expiryDate", p."receivedAt", b."batchNo", b."mfgDate",
        b."certificateStatus"::text AS "certificateStatus", b."isOpening", p."reviewFields"
      FROM "warehouse_stock_positions" p JOIN "warehouse_batches" b ON b."id" = p."batchId"
      WHERE p."warehouseId" = ${warehouseId}::uuid AND p."variantId" = ANY(${[...new Set(variantIds)]}::uuid[])
        AND p."available" > 0 AND NOT b."qualityBlocked"
      ORDER BY p."variantId", p."expiryDate" NULLS LAST, p."receivedAt", p."id"
      LIMIT 2000`;
  }

  /** Available, thresholds and open inbound of some SKUs at one warehouse (restock prefill). */
  levels(warehouseId: string, variantIds: readonly string[]) {
    if (variantIds.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw<
      {
        variantId: string;
        sku: string;
        name: string;
        available: number;
        reorderLevel: number;
        targetStock: number;
        safetyStock: number;
        inbound: number;
      }[]
    >`
      SELECT v."variantId", v."sku", v."name", COALESCE(s."available", 0)::int AS available,
        COALESCE(t."reorderLevel", 0) AS "reorderLevel", COALESCE(t."targetStock", 0) AS "targetStock",
        COALESCE(t."safetyStock", 0) AS "safetyStock", COALESCE(ib.qty, 0)::int AS inbound
      FROM "warehouse_variant_projection" v
      LEFT JOIN "warehouse_stock_summary" s ON s."variantId" = v."variantId" AND s."warehouseId" = ${warehouseId}::uuid
      LEFT JOIN "warehouse_stock_thresholds" t ON t."variantId" = v."variantId" AND t."warehouseId" = ${warehouseId}::uuid
      LEFT JOIN LATERAL (
        SELECT sum(GREATEST(COALESCE(l."approvedQty", l."requestedQty") - l."receivedQty", 0))::int AS qty
        FROM "warehouse_restock_lines" l JOIN "warehouse_restock_requests" r ON r."id" = l."requestId"
        WHERE r."destWarehouseId" = ${warehouseId}::uuid AND l."variantId" = v."variantId"
          AND r."status" IN ('APPROVED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED')
      ) ib ON true
      WHERE v."variantId" = ANY(${[...new Set(variantIds)]}::uuid[])`;
  }

  /** Vendor ↔ SKU supply rows for some SKUs (ownership model, unit QR flag). */
  vendorSupply(variantIds: readonly string[]) {
    return withPrismaErrors(() =>
      this.db.wmsVendorVariant.findMany({
        where: { variantId: { in: [...new Set(variantIds)] } },
        select: {
          vendorId: true,
          variantId: true,
          ownershipModel: true,
          requiresUnitQr: true,
          isPreferred: true,
          leadTimeDays: true,
        },
      }),
    );
  }

  // ── receipts ──

  receiptByKey(idempotencyKey: string) {
    return withPrismaErrors(() =>
      this.db.wmsReceipt.findUnique({ where: { idempotencyKey }, select: { id: true } }),
    );
  }

  async createReceipt(
    tx: Tx,
    r: Omit<Prisma.WmsReceiptUncheckedCreateInput, 'lines'> & {
      id: string;
      lines: Omit<Prisma.WmsReceiptLineCreateManyInput, 'receiptId'>[];
    },
  ): Promise<void> {
    const { lines, ...head } = r;
    await tx.wmsReceipt.create({ data: head, select: { id: true } });
    await tx.wmsReceiptLine.createMany({ data: lines.map((l) => ({ ...l, receiptId: r.id })) });
  }

  receipt(id: string) {
    return withPrismaErrors(() =>
      this.db.wmsReceipt.findUnique({
        where: { id },
        include: { lines: { orderBy: { lineNo: 'asc' } } },
      }),
    );
  }

  receipts(
    scope: 'ALL' | readonly string[],
    q: { warehouseId?: string; cursor?: string; limit: number },
  ) {
    return withPrismaErrors(() =>
      this.db.wmsReceipt.findMany({
        where: {
          ...(q.warehouseId !== undefined
            ? { warehouseId: q.warehouseId }
            : scope === 'ALL'
              ? {}
              : { warehouseId: { in: [...scope] } }),
          ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
        },
        select: {
          id: true,
          cnNo: true,
          warehouseId: true,
          sourceType: true,
          vendorId: true,
          receivedAt: true,
          _count: { select: { lines: true } },
        },
        orderBy: { id: 'desc' },
        take: q.limit + 1,
      }),
    );
  }

  // ── adjustments ──

  adjustmentByKey(idempotencyKey: string) {
    return withPrismaErrors(() =>
      this.db.wmsStockAdjustment.findUnique({ where: { idempotencyKey }, select: { id: true } }),
    );
  }

  createAdjustment(tx: Tx, data: Prisma.WmsStockAdjustmentUncheckedCreateInput) {
    return tx.wmsStockAdjustment.create({ data, select: { id: true } });
  }

  adjustment(id: string) {
    return withPrismaErrors(() => this.db.wmsStockAdjustment.findUnique({ where: { id } }));
  }

  /** false when the version moved on (someone else decided first). */
  async decideAdjustment(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.WmsStockAdjustmentUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const r = await tx.wmsStockAdjustment.updateMany({
      where: { id, version, status: 'PENDING_APPROVAL' },
      data: { ...data, version: { increment: 1 } },
    });
    return r.count === 1;
  }

  adjustments(
    scope: 'ALL' | readonly string[],
    q: { warehouseId?: string; status?: string; cursor?: string; limit: number },
  ) {
    return withPrismaErrors(() =>
      this.db.wmsStockAdjustment.findMany({
        where: {
          ...(q.warehouseId !== undefined
            ? { warehouseId: q.warehouseId }
            : scope === 'ALL'
              ? {}
              : { warehouseId: { in: [...scope] } }),
          ...(q.status === undefined
            ? {}
            : { status: q.status as Prisma.WmsStockAdjustmentWhereInput['status'] }),
          ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
        },
        orderBy: { id: 'desc' },
        take: q.limit + 1,
      }),
    );
  }

  // ── thresholds ──

  threshold(warehouseId: string, variantId: string) {
    return withPrismaErrors(() =>
      this.db.wmsStockThreshold.findUnique({
        where: { warehouseId_variantId: { warehouseId, variantId } },
      }),
    );
  }

  upsertThreshold(
    tx: Tx,
    warehouseId: string,
    r: { variantId: string; safetyStock: number; reorderLevel: number; targetStock: number },
    userId: string | null,
  ) {
    const values = {
      safetyStock: r.safetyStock,
      reorderLevel: r.reorderLevel,
      targetStock: r.targetStock,
      updatedByUserId: userId,
    };
    return tx.wmsStockThreshold.upsert({
      where: { warehouseId_variantId: { warehouseId, variantId: r.variantId } },
      create: { warehouseId, variantId: r.variantId, ...values, version: 1 },
      update: { ...values, version: { increment: 1 } },
    });
  }

  // ── lifecycle proposals ──

  createProposal(tx: Tx, data: Prisma.WmsTransitionProposalUncheckedCreateInput) {
    return tx.wmsTransitionProposal.create({ data });
  }

  proposal(id: string, tx?: Tx) {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsTransitionProposal.findUnique({ where: { id } }),
    );
  }

  proposals(q: { status?: string; cursor?: string; limit: number }) {
    return withPrismaErrors(() =>
      this.db.wmsTransitionProposal.findMany({
        where: {
          ...(q.status === undefined
            ? {}
            : { status: q.status as Prisma.WmsTransitionProposalWhereInput['status'] }),
          ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
        },
        orderBy: { id: 'desc' },
        take: q.limit + 1,
      }),
    );
  }

  async decideProposal(
    tx: Tx,
    id: string,
    status: 'APPROVED' | 'REJECTED',
    by: string,
    note: string | null,
  ): Promise<boolean> {
    const r = await tx.wmsTransitionProposal.updateMany({
      where: { id, status: 'PENDING' },
      data: { status, decidedBy: by, decidedAt: new Date(), decisionNote: note },
    });
    return r.count === 1;
  }

  async applyProposal(
    tx: Tx,
    p: {
      from: StockStatus;
      to: StockStatus;
      add: boolean;
      requiredEvent: string;
      roleLabel: string;
      permissionKey: string | null;
    },
  ): Promise<void> {
    const where = { fromStatus_toStatus: { fromStatus: p.from, toStatus: p.to } };
    if (!p.add) {
      await tx.wmsStatusTransition.updateMany({
        where: { fromStatus: p.from, toStatus: p.to },
        data: { isActive: false, version: { increment: 1 } },
      });
      return;
    }
    await tx.wmsStatusTransition.upsert({
      where,
      create: {
        fromStatus: p.from,
        toStatus: p.to,
        requiredEvent: p.requiredEvent,
        roleLabel: p.roleLabel,
        permissionKey: p.permissionKey,
        systemOnly: p.permissionKey === null,
        sortOrder: 900,
      },
      update: {
        requiredEvent: p.requiredEvent,
        roleLabel: p.roleLabel,
        permissionKey: p.permissionKey,
        systemOnly: p.permissionKey === null,
        isActive: true,
        version: { increment: 1 },
      },
    });
  }

  // ── cutover helpers ──

  async hasSummary(tx: Tx, warehouseId: string, variantId: string): Promise<boolean> {
    const r = await tx.wmsStockSummary.findUnique({
      where: { warehouseId_variantId: { warehouseId, variantId } },
      select: { warehouseId: true },
    });
    return r !== null;
  }

  /** Threshold row only when none exists (cutover copy never overwrites WMS edits). */
  async seedThreshold(
    tx: Tx,
    warehouseId: string,
    variantId: string,
    t: { safetyStock: number; reorderLevel: number; targetStock: number },
  ): Promise<void> {
    await tx.wmsStockThreshold.upsert({
      where: { warehouseId_variantId: { warehouseId, variantId } },
      create: { warehouseId, variantId, ...t, version: 1 },
      update: {},
      select: { warehouseId: true },
    });
  }

  async lockVariantPositions(
    tx: Tx,
    warehouseId: string,
    variantId: string,
  ): Promise<PositionRow[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "warehouse_stock_positions"
      WHERE "warehouseId" = ${warehouseId}::uuid AND "variantId" = ${variantId}::uuid`;
    return this.lockPositions(
      tx,
      rows.map((r) => r.id),
    );
  }

  /** Sellable (available + reserved + picked + packed) and damaged per warehouse × SKU. */
  summaryTotals(warehouseId?: string) {
    return this.db.$queryRaw<
      { warehouseId: string; variantId: string; sellable: number; damaged: number }[]
    >(
      Prisma.sql`SELECT "warehouseId", "variantId",
          ("available" + "reserved" + "picked" + "packed")::int AS "sellable", "damaged"
        FROM "warehouse_stock_summary"
        ${warehouseId === undefined ? Prisma.empty : Prisma.sql`WHERE "warehouseId" = ${warehouseId}::uuid`}`,
    );
  }

  // ── vendors ──

  vendors(q: { q?: string; variantId?: string; status?: string; cursor?: string; limit: number }) {
    return withPrismaErrors(() =>
      this.db.wmsVendor.findMany({
        where: {
          ...(q.q === undefined
            ? {}
            : {
                OR: [
                  { name: { contains: q.q, mode: 'insensitive' } },
                  { code: { contains: q.q.toUpperCase() } },
                ],
              }),
          ...(q.variantId === undefined ? {} : { variants: { some: { variantId: q.variantId } } }),
          ...(q.status === undefined ? {} : { status: q.status as 'ACTIVE' | 'INACTIVE' }),
          ...(q.cursor === undefined ? {} : { id: { gt: q.cursor } }),
        },
        orderBy: { id: 'asc' },
        take: q.limit + 1,
      }),
    );
  }

  vendor(id: string, tx?: Tx) {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsVendor.findUnique({ where: { id }, include: { variants: true } }),
    );
  }

  vendorsByIds(ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsVendor.findMany({
        where: { id: { in: [...new Set(ids)] } },
        select: {
          id: true,
          code: true,
          name: true,
          gstin: true,
          defaultOwnership: true,
          status: true,
        },
      }),
    );
  }

  createVendor(tx: Tx, data: Prisma.WmsVendorUncheckedCreateInput) {
    return tx.wmsVendor.create({ data });
  }

  async updateVendor(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.WmsVendorUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const r = await tx.wmsVendor.updateMany({
      where: { id, version },
      data: { ...data, version: { increment: 1 } },
    });
    return r.count === 1;
  }

  // ── D-79 vendor master owned by vendor-service ──

  vendorBySource(sourceKey: string, tx?: Tx) {
    return (tx ?? this.db).wmsVendor.findUnique({ where: { sourceKey } });
  }

  /** Every vendor (keyset on id) for the vendor-service backfill. */
  vendorsPage(cursor: string | undefined, limit: number) {
    return this.db.wmsVendor.findMany({
      orderBy: { id: 'asc' },
      take: limit + 1,
      ...(cursor === undefined ? {} : { where: { id: { gt: cursor } } }),
      select: {
        id: true,
        code: true,
        name: true,
        gstin: true,
        phone: true,
        email: true,
        status: true,
        sourceKey: true,
        profileVersion: true,
      },
    });
  }

  /** Applies a profile snapshot when newer than the last one; false = stale or unknown vendor. */
  async applyVendorProfile(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.WmsVendorUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const r = await tx.wmsVendor.updateMany({
      where: { id, OR: [{ profileVersion: null }, { profileVersion: { lt: version } }] },
      data: { ...data, profileVersion: version, version: { increment: 1 } },
    });
    return r.count === 1;
  }

  /** Next supply snapshot of a vendor: bumps supplyVersion (row lock) and lists its SKUs. */
  async supplySnapshot(
    tx: Tx,
    vendorId: string,
  ): Promise<{ version: number; variantIds: string[] } | null> {
    const [v] = await tx.$queryRaw<{ supplyVersion: number }[]>`
      UPDATE "warehouse_vendors" SET "supplyVersion" = "supplyVersion" + 1
      WHERE "id" = ${vendorId}::uuid RETURNING "supplyVersion"`;
    if (v === undefined) return null;
    const rows = await tx.wmsVendorVariant.findMany({
      where: { vendorId },
      select: { variantId: true },
    });
    return { version: v.supplyVersion, variantIds: rows.map((r) => r.variantId) };
  }

  async replaceVendorVariants(
    tx: Tx,
    vendorId: string,
    rows: Omit<Prisma.WmsVendorVariantCreateManyInput, 'vendorId'>[],
  ): Promise<void> {
    await tx.wmsVendorVariant.deleteMany({ where: { vendorId } });
    // A SKU has one preferred vendor: clear it elsewhere first.
    const preferred = rows.filter((r) => r.isPreferred === true).map((r) => r.variantId);
    if (preferred.length > 0)
      await tx.wmsVendorVariant.updateMany({
        where: { variantId: { in: preferred }, isPreferred: true },
        data: { isPreferred: false },
      });
    if (rows.length > 0)
      await tx.wmsVendorVariant.createMany({ data: rows.map((r) => ({ ...r, vendorId })) });
  }

  // ── jobs ──

  /** Positions with available units whose expiry is before `today`. */
  async expiredAvailable(today: Date, limit: number): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "warehouse_stock_positions"
      WHERE "available" > 0 AND "expiryDate" < ${today}::date
      ORDER BY "expiryDate", "id" LIMIT ${limit}`;
    return rows.map((r) => r.id);
  }

  /** summary.nearExpiry = available units expiring within `days` (one statement). */
  async refreshNearExpiry(today: Date, days: number): Promise<void> {
    await this.db.$executeRaw`
      UPDATE "warehouse_stock_summary" s SET "nearExpiry" = COALESCE(x."units", 0), "updatedAt" = now()
      FROM (
        SELECT sm."warehouseId", sm."variantId", (
          SELECT COALESCE(sum(p."available"), 0)::int FROM "warehouse_stock_positions" p
          WHERE p."warehouseId" = sm."warehouseId" AND p."variantId" = sm."variantId"
            AND p."expiryDate" IS NOT NULL
            AND p."expiryDate" < (${today}::date + ${days}::int)
        ) AS "units"
        FROM "warehouse_stock_summary" sm
      ) x
      WHERE s."warehouseId" = x."warehouseId" AND s."variantId" = x."variantId"
        AND s."nearExpiry" IS DISTINCT FROM COALESCE(x."units", 0)`;
  }

  /** Serialized batches whose unit QR count per status differs from the position columns. */
  unitMismatches(limit: number) {
    return this.db.$queryRaw<
      { batchId: string; warehouseId: string; status: string; units: number; column: number }[]
    >`
      WITH cols AS (
        SELECT p."batchId", p."warehouseId", c.status, sum(c.qty)::int AS qty
        FROM "warehouse_stock_positions" p
        JOIN "warehouse_batches" b ON b."id" = p."batchId" AND b."serialized"
        CROSS JOIN LATERAL (VALUES
          ('QC_HOLD', p."qcHold"), ('AVAILABLE', p."available"), ('RESERVED', p."reserved"),
          ('PICKED', p."picked"), ('PACKED', p."packed"), ('QUARANTINED', p."quarantined"),
          ('DAMAGED', p."damaged"), ('EXPIRED', p."expired"), ('RETURNED', p."returned")
        ) AS c(status, qty)
        GROUP BY 1, 2, 3
      ), units AS (
        SELECT u."batchId", u."warehouseId", u."status"::text AS status, count(*)::int AS qty
        FROM "warehouse_stock_units" u
        WHERE u."warehouseId" IS NOT NULL AND u."status"::text IN
          ('QC_HOLD','AVAILABLE','RESERVED','PICKED','PACKED','QUARANTINED','DAMAGED','EXPIRED','RETURNED')
        GROUP BY 1, 2, 3
      )
      SELECT COALESCE(c."batchId", u."batchId") AS "batchId", COALESCE(c."warehouseId", u."warehouseId") AS "warehouseId",
        COALESCE(c.status, u.status) AS status, COALESCE(u.qty, 0) AS units, COALESCE(c.qty, 0) AS "column"
      FROM cols c FULL JOIN units u ON u."batchId" = c."batchId" AND u."warehouseId" = c."warehouseId" AND u.status = c.status
      WHERE COALESCE(u.qty, 0) <> COALESCE(c.qty, 0)
      LIMIT ${limit}`;
  }

  // ── lifecycle ──

  transitions(tx?: Tx) {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsStatusTransition.findMany({
        orderBy: [{ sortOrder: 'asc' }, { fromStatus: 'asc' }],
      }),
    );
  }

  /** D-78 N03: the caller's requests in the approvals inbox. */
  inboxRows(f: InboxFilter, take: number): Promise<InboxRow[]> {
    return this.db.$queryRaw<InboxRow[]>(
      inboxSql(
        Prisma.sql`SELECT 'STOCK_ADJUSTMENT'::text AS subject, a."id", a."adjNo" AS "refNo",
        ('Stock adjustment · ' || a."reasonCode") AS title, a."requestedBy", a."createdAt" AS "requestedAt",
        (CASE a."status"::text WHEN 'PENDING_APPROVAL' THEN 'PENDING' WHEN 'APPLIED' THEN 'APPROVED' ELSE 'REJECTED' END) AS status,
        a."decidedAt", a."warehouseId", ('stock/adjustments/' || a."id") AS "deepLink"
      FROM "warehouse_stock_adjustments" a
      WHERE a."status"::text = 'PENDING_APPROVAL' OR a."decidedBy" IS NOT NULL`,
        f,
        take,
      ),
    );
  }
}
