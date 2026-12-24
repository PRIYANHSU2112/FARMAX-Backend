import { FEED_ORDER, type FeedPosition, type FeedRow, feedWhere } from '@farmx/common/feeds';
import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { SOR_ALERT_BEFORE, SOR_MAX_DAYS, SOR_RETURN_BEFORE } from '../stock/index.js';
import type { ConsignmentFilter, ConsignmentState, InvoiceStatus } from './accounting.types.js';

export type InvoiceRecord = Prisma.WmsSupplierInvoiceGetPayload<object>;
export type InvoiceInsert = Omit<
  Prisma.WmsSupplierInvoiceUncheckedCreateInput,
  'id' | 'createdAt' | 'updatedAt'
>;
export type InvoiceChange = Prisma.WmsSupplierInvoiceUncheckedUpdateManyInput;

export interface ConsignmentRow {
  id: string;
  warehouseId: string;
  warehouseName: string;
  vendorId: string;
  vendorName: string;
  variantId: string;
  sku: string | null;
  productName: string | null;
  batchNo: string;
  expiryDate: string | null;
  binCode: string | null;
  ownerType: string;
  units: number;
  /** Back from a customer, not decided yet. */
  undecided: number;
  challanDate: string | null;
  returnBy: string | null;
  dueOn: string | null;
  daysLeft: number | null;
  state: ConsignmentState;
}

export interface WaitingRow {
  kind: 'RETURN' | 'LOSS' | 'COUNT';
  key: string;
  no: string;
  about: string;
  warehouseId: string;
  warehouseName: string;
  since: Date;
  units: number;
}

/** Units FarmX lost (LOSS), or that the logistics partner damaged and has to pay for (CLAIM). */
export interface StockLossRow {
  id: string;
  updatedAt: Date;
  kind: 'LOSS' | 'CLAIM';
  no: string | null;
  reason: string | null;
  warehouseId: string;
  /** The warehouse whose purchase price counts (a transfer: where the units came from). */
  costAt: string;
  borneBy: 'FARMX' | 'LOGISTICS';
  /** `unitCostPaise` is what the write-off was priced at; null = the cost of the day. */
  lines: { variantId: string; qty: number; unitCostPaise: number | null }[];
}

export interface InvoiceFilter {
  warehouseIds: 'ALL' | readonly string[];
  status?: InvoiceStatus;
  q?: string;
}

const DUE_STATE: Record<ConsignmentState, Prisma.Sql> = {
  OVERDUE: Prisma.sql`s."daysLeft" < 0`,
  RETURN_NOW: Prisma.sql`s."daysLeft" BETWEEN 0 AND ${SOR_RETURN_BEFORE}::int`,
  DUE_SOON: Prisma.sql`s."daysLeft" BETWEEN ${SOR_RETURN_BEFORE + 1}::int AND ${SOR_ALERT_BEFORE}::int`,
  OK: Prisma.sql`COALESCE(s."daysLeft" > ${SOR_ALERT_BEFORE}::int, true)`,
};

/**
 * Vendor-owned units in our hands per bin and batch. Units a customer sent back are counted apart:
 * until someone decides on them they are not the vendor's stock again.
 */
const consignmentRows = (f: ConsignmentFilter) => Prisma.sql`
  SELECT s.*, s."dueOn" - (now() AT TIME ZONE 'Asia/Kolkata')::date AS "daysLeft" FROM (
    SELECT p."id", p."warehouseId", w."name" AS "warehouseName", p."vendorId", wv."name" AS "vendorName",
      p."variantId", v."sku", v."name" AS "productName", b."batchNo", p."expiryDate", bin."code" AS "binCode",
      p."ownerType"::text AS "ownerType",
      p."qcHold" + p."available" + p."reserved" + p."picked" + p."packed" + p."quarantined" + p."damaged" + p."expired" AS "units",
      p."returned" AS "undecided", p."challanDate",
      CASE WHEN p."ownerType" = 'SOR' THEN
        p."challanDate" + LEAST(COALESCE(r."returnWindowDays", ${SOR_MAX_DAYS}::int), ${SOR_MAX_DAYS}::int) END AS "dueOn"
    FROM "warehouse_stock_positions" p
    JOIN "warehouse_batches" b ON b."id" = p."batchId"
    JOIN "warehouse_warehouses" w ON w."id" = p."warehouseId"
    JOIN "warehouse_vendors" wv ON wv."id" = p."vendorId"
    LEFT JOIN "warehouse_bins" bin ON bin."id" = p."binId"
    LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
    LEFT JOIN "warehouse_ownership_rules" r
      ON r."status" = 'ACTIVE' AND r."vendorId" = p."vendorId" AND r."variantId" = p."variantId"
    WHERE p."ownerType" IN ('SOR', 'JIT')
      ${f.vendorId === undefined ? Prisma.empty : Prisma.sql`AND p."vendorId" = ${f.vendorId}::uuid`}
      ${f.warehouseId === undefined ? Prisma.empty : Prisma.sql`AND p."warehouseId" = ${f.warehouseId}::uuid`}
      ${
        f.q === undefined
          ? Prisma.empty
          : Prisma.sql`AND (b."batchNo" ILIKE ${`%${f.q}%`} OR v."sku" ILIKE ${`%${f.q}%`} OR v."name" ILIKE ${`%${f.q}%`})`
      }
  ) s WHERE s."units" + s."undecided" > 0`;

/**
 * Is this product of a receiving FarmX's own stock? Vendor-owned goods are bought when they are sold,
 * so a supplier bill or debit note for them is not a purchase.
 */
const ownedLine = (receivingId: Prisma.Sql, variantId: Prisma.Sql) => Prisma.sql`
  COALESCE((SELECT bool_or(COALESCE(x."ownerType", rl."ownerType", 'FARMX') = 'FARMX')
    FROM "warehouse_receiving_lines" rl
    LEFT JOIN "warehouse_receipt_lines" x ON x."receiptId" = rl."receiptId" AND x."lineNo" = rl."receiptLineNo"
    WHERE rl."receivingId" = ${receivingId} AND (${variantId} IS NULL OR rl."variantId" = ${variantId})), true)`;

/** Rows of a feed after a position, on any pair of time and id columns. */
const after = (at: Prisma.Sql, id: Prisma.Sql, p: FeedPosition) =>
  Prisma.sql`${at} >= ${p.at} AND (${at} > ${p.at} OR ${id} > ${p.id}::uuid)`;

const whereOf = (f: InvoiceFilter): Prisma.WmsSupplierInvoiceWhereInput => ({
  ...(f.warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...f.warehouseIds] } }),
  ...(f.status === undefined ? {} : { status: f.status }),
  ...(f.q === undefined
    ? {}
    : {
        OR: [
          { invoiceNo: { contains: f.q, mode: 'insensitive' } },
          { docNo: { contains: f.q, mode: 'insensitive' } },
          { rcvNo: { contains: f.q, mode: 'insensitive' } },
          { vendorName: { contains: f.q, mode: 'insensitive' } },
          { grnNos: { has: f.q.toUpperCase() } },
        ],
      }),
});

/** D-78 D5 supplier invoices (`warehouse_supplier_invoices`). */
export class AccountingRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  page(f: InvoiceFilter, skip: number, take: number): Promise<[InvoiceRecord[], number]> {
    const where = whereOf(f);
    return withPrismaErrors(() =>
      Promise.all([
        this.db.wmsSupplierInvoice.findMany({
          where,
          orderBy: [{ capturedAt: 'desc' }, { id: 'desc' }],
          skip,
          take,
        }),
        this.db.wmsSupplierInvoice.count({ where }),
      ]),
    );
  }

  /** Donut: invoices per status in scope (ignores status / q filters). */
  async byStatus(warehouseIds: 'ALL' | readonly string[]): Promise<Map<string, number>> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsSupplierInvoice.groupBy({
        by: ['status'],
        where: warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...warehouseIds] } },
        _count: { _all: true },
      }),
    );
    return new Map(rows.map((r) => [r.status, r._count._all]));
  }

  find(id: string): Promise<InvoiceRecord | null> {
    return withPrismaErrors(() => this.db.wmsSupplierInvoice.findUnique({ where: { id } }));
  }

  byKey(key: string): Promise<InvoiceRecord | null> {
    return withPrismaErrors(() =>
      this.db.wmsSupplierInvoice.findUnique({ where: { createKey: key } }),
    );
  }

  /** Row lock: serialises capture / resubmission of one receiving. */
  async lockByReceiving(tx: Tx, receivingId: string): Promise<InvoiceRecord | null> {
    const ids = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "warehouse_supplier_invoices" WHERE "receivingId" = ${receivingId}::uuid FOR UPDATE`;
    const id = ids[0]?.id;
    return id === undefined ? null : tx.wmsSupplierInvoice.findUnique({ where: { id } });
  }

  /** Another live (non-rejected) invoice of the vendor with this number. */
  async numberTaken(
    tx: Tx,
    vendorId: string,
    invoiceNo: string,
    exceptId?: string,
  ): Promise<boolean> {
    const hit = await tx.wmsSupplierInvoice.findFirst({
      where: {
        vendorId,
        invoiceNo: { equals: invoiceNo, mode: 'insensitive' },
        status: { not: 'REJECTED' },
        ...(exceptId === undefined ? {} : { id: { not: exceptId } }),
      },
      select: { id: true },
    });
    return hit !== null;
  }

  insert(tx: Tx, data: InvoiceInsert): Promise<InvoiceRecord> {
    return withPrismaErrors(() => tx.wmsSupplierInvoice.create({ data }));
  }

  /** Versioned, state-guarded update; false when another writer won. */
  async update(
    tx: Tx,
    id: string,
    expected: { version: number; statuses: readonly InvoiceStatus[] },
    data: InvoiceChange,
  ): Promise<boolean> {
    const r = await withPrismaErrors(() =>
      tx.wmsSupplierInvoice.updateMany({
        where: { id, version: expected.version, status: { in: [...expected.statuses] } },
        data: { ...data, version: { increment: 1 } },
      }),
    );
    return r.count === 1;
  }

  /** Live (non-rejected) invoices in scope, for the pending-invoice KPI. */
  live(warehouseIds: 'ALL' | readonly string[]): Promise<number> {
    return withPrismaErrors(() =>
      this.db.wmsSupplierInvoice.count({
        where: {
          status: { not: 'REJECTED' },
          ...(warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...warehouseIds] } }),
        },
      }),
    );
  }

  // ── D-84 feeds for accounting-service ──

  /** Shipments that left the warehouse; `updatedAt` is the moment they left. */
  async dispatches(p: FeedPosition, limit: number) {
    const rows = await this.db.wmsShipment.findMany({
      where: {
        OR: [{ dispatchedAt: { gt: p.at } }, { dispatchedAt: p.at, id: { gt: p.id } }],
      },
      orderBy: [{ dispatchedAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: {
        id: true,
        shipmentNo: true,
        orderId: true,
        warehouseId: true,
        status: true,
        invoiceDocNo: true,
        draftInvoiceNo: true,
        dispatchedAt: true,
      },
    });
    return rows.map((s) => ({ ...s, updatedAt: s.dispatchedAt ?? p.at }));
  }

  /** Which vendor supplies which SKU, with the vendor-owned units in stock (all, or of these SKUs). */
  vendorSkus(variantIds?: readonly string[]) {
    return this.db.$queryRaw<
      { vendorId: string; vendorName: string; variantId: string; sku: string | null; qty: number }[]
    >`
      SELECT x."vendorId", v."name" AS "vendorName", x."variantId", p."sku", x.qty FROM (
        SELECT "vendorId", "variantId", SUM(qty)::int AS qty FROM (
          SELECT "vendorId", "variantId", "available" + "reserved" + "picked" + "packed" + "qcHold" AS qty
          FROM "warehouse_stock_positions" WHERE "vendorId" IS NOT NULL AND "ownerType" IN ('SOR', 'JIT')
          UNION ALL SELECT "vendorId", "variantId", 0 FROM "warehouse_vendor_variants" WHERE "ownershipModel" <> 'FARMX'
        ) s GROUP BY 1, 2
      ) x JOIN "warehouse_vendors" v ON v."id" = x."vendorId"
      LEFT JOIN "warehouse_variant_projection" p ON p."variantId" = x."variantId"
      WHERE ${variantIds === undefined ? Prisma.sql`x.qty > 0` : Prisma.sql`x."variantId" = ANY(${[...variantIds]}::uuid[])`}
      ORDER BY v."name" LIMIT 5000`;
  }

  /** D-84 consignment register, the lots nearest to their return date first. Keyset on (dueOn, id). */
  consignment(f: ConsignmentFilter, from: [string, string] | null, limit: number) {
    return this.db.$queryRaw<ConsignmentRow[]>`
      SELECT s."id", s."warehouseId", s."warehouseName", s."vendorId", s."vendorName", s."variantId", s."sku",
        s."productName", s."batchNo", s."expiryDate"::text AS "expiryDate", s."binCode", s."ownerType", s."units",
        s."undecided", s."challanDate"::text AS "challanDate", s."dueOn"::text AS "dueOn",
        (s."dueOn" - ${SOR_RETURN_BEFORE}::int)::text AS "returnBy", s."daysLeft",
        CASE WHEN ${DUE_STATE.OVERDUE} THEN 'OVERDUE' WHEN ${DUE_STATE.RETURN_NOW} THEN 'RETURN_NOW'
          WHEN ${DUE_STATE.DUE_SOON} THEN 'DUE_SOON' ELSE 'OK' END AS "state"
      FROM (${consignmentRows(f)}) s
      WHERE ${f.state === undefined ? Prisma.sql`true` : DUE_STATE[f.state]}
        ${from === null ? Prisma.empty : Prisma.sql`AND (COALESCE(s."dueOn", 'infinity'::date), s."id") > (${from[0]}::date, ${from[1]}::uuid)`}
      ORDER BY COALESCE(s."dueOn", 'infinity'::date), s."id" LIMIT ${limit}`;
  }

  async consignmentTotals(f: ConsignmentFilter) {
    const [r] = await this.db.$queryRaw<
      {
        units: number;
        vendors: number;
        undecided: number;
        dueSoon: number;
        returnNow: number;
        overdue: number;
      }[]
    >`
      SELECT COALESCE(SUM(s."units"), 0)::int AS "units", COUNT(DISTINCT s."vendorId")::int AS "vendors",
        COALESCE(SUM(s."undecided"), 0)::int AS "undecided",
        COALESCE(SUM(s."units") FILTER (WHERE ${DUE_STATE.DUE_SOON}), 0)::int AS "dueSoon",
        COALESCE(SUM(s."units") FILTER (WHERE ${DUE_STATE.RETURN_NOW}), 0)::int AS "returnNow",
        COALESCE(SUM(s."units") FILTER (WHERE ${DUE_STATE.OVERDUE}), 0)::int AS "overdue"
      FROM (${consignmentRows(f)}) s WHERE ${f.state === undefined ? Prisma.sql`true` : DUE_STATE[f.state]}`;
    return r ?? { units: 0, vendors: 0, undecided: 0, dueSoon: 0, returnNow: 0, overdue: 0 };
  }

  /**
   * D-84: what still waits for a person, so a vendor is neither paid nor charged: returned units
   * without a bearer, open loss cases, and vendor-owned units a count or adjustment took off the shelf.
   */
  waiting(before: Date, limit: number) {
    return this.db.$queryRaw<WaitingRow[]>`
      SELECT x.*, w."name" AS "warehouseName" FROM (
        SELECT 'RETURN' AS "kind", r."id"::text AS "key", r."returnNo" AS "no", r."shipmentNo" AS "about", r."warehouseId",
          r."receivedAt" AS "since", (SELECT COALESCE(SUM((u->>'qty')::int), 0) FROM jsonb_array_elements(r."units") u
            WHERE u->>'borneBy' IS NULL AND u->>'allocationId' IS NOT NULL)::int AS "units"
        FROM "warehouse_returns" r
        WHERE r."receivedAt" < ${before} AND (r."status" IN ('RECEIVED', 'INSPECTED') OR r."id"::text IN (
          SELECT h."sourceRef" FROM "warehouse_quality_holds" h
          WHERE h."source" = 'RETURN' AND h."status" NOT IN ('CLOSED', 'CANCELLED')))
        UNION ALL
        SELECT 'LOSS', c."id"::text, c."caseNo", c."shipmentNo", c."warehouseId", c."createdAt", c."units"
        FROM "warehouse_loss_cases" c WHERE c."status" IN ('OPEN', 'SUBMITTED') AND c."createdAt" < ${before}
        UNION ALL
        SELECT 'COUNT', m."warehouseId"::text || ':' || m."batchId"::text, b."batchNo", COALESCE(v."name", 'a vendor'), m."warehouseId",
          MIN(m."createdAt"), -SUM(CASE WHEN m."toStatus" = 'WRITTEN_OFF' THEN -m."qty" ELSE m."qty" END)::int
        FROM "warehouse_stock_movements" m
        JOIN "warehouse_batches" b ON b."id" = m."batchId" LEFT JOIN "warehouse_vendors" v ON v."id" = b."vendorId"
        WHERE m."type" = 'ADJUSTMENT' AND m."ownerType" IN ('SOR', 'JIT') AND m."createdAt" > now() - interval '180 days'
        GROUP BY m."warehouseId", m."batchId", b."batchNo", v."name"
      ) x JOIN "warehouse_warehouses" w ON w."id" = x."warehouseId"
      WHERE x."units" > 0 ORDER BY x."since" LIMIT ${limit}`;
  }

  /** Posted supplier invoices with the lines FarmX owns marked. */
  supplierInvoices(p: FeedPosition, limit: number): Promise<FeedRow[]> {
    return this.db.$queryRaw`
      SELECT i."id", i."updatedAt", i."docNo", i."vendorId", i."vendorName", v."gstin" AS "vendorGstin", i."warehouseId",
        i."invoiceNo", i."invoiceDate"::text AS "invoiceDate", i."grnNos", i."postedAt", i."taxablePaise", i."taxPaise", i."totalPaise",
        (SELECT jsonb_agg(jsonb_build_object('variantId', l->'variantId', 'sku', l->'sku', 'name', l->'name',
            'qty', l->'invoiceQty', 'amountPaise', l->'amountPaise',
            'owned', ${ownedLine(Prisma.sql`i."receivingId"`, Prisma.sql`(l->>'variantId')::uuid`)}))
          FROM jsonb_array_elements(i."lines") l WHERE (l->>'invoiceQty')::int > 0) AS "lines"
      FROM "warehouse_supplier_invoices" i LEFT JOIN "warehouse_vendors" v ON v."id" = i."vendorId"
      WHERE i."status" = 'POSTED' AND ${after(Prisma.sql`i."updatedAt"`, Prisma.sql`i."id"`, p)}
      ORDER BY i."updatedAt", i."id" LIMIT ${limit}`;
  }

  /** Approved debit notes; one without a receiving follows its vendor return, else the vendor's usual terms. */
  debitNotes(p: FeedPosition, limit: number): Promise<FeedRow[]> {
    return this.db.$queryRaw`
      SELECT d."id", d."updatedAt", d."dnNo", d."vendorId", v."name" AS "vendorName", v."gstin" AS "vendorGstin", d."warehouseId",
        d."reason", COALESCE(d."decidedAt", d."updatedAt") AS "decidedAt",
        (SELECT jsonb_agg(jsonb_build_object('kind', l."kind", 'variantId', l."variantId", 'description', l."description",
            'qty', l."qty", 'gstRateBp', (l."gstRate" * 100)::int, 'amountPaise', (l."amount" * 100)::bigint,
            'taxPaise', (l."tax" * 100)::bigint,
            'owned', CASE
              WHEN d."receivingId" IS NOT NULL THEN ${ownedLine(Prisma.sql`d."receivingId"`, Prisma.sql`l."variantId"`)}
              WHEN EXISTS (SELECT 1 FROM "warehouse_vendor_returns" r WHERE r."debitNoteId" = d."id" AND r."vendorId" = d."vendorId") THEN true
              ELSE COALESCE((SELECT bool_or(vv."ownershipModel" = 'FARMX') FROM "warehouse_vendor_variants" vv
                WHERE vv."vendorId" = d."vendorId" AND (l."variantId" IS NULL OR vv."variantId" = l."variantId")), true) END)
            ORDER BY l."lineNo")
          FROM "warehouse_debit_note_lines" l WHERE l."debitNoteId" = d."id") AS "lines"
      FROM "warehouse_debit_notes" d JOIN "warehouse_vendors" v ON v."id" = d."vendorId"
      WHERE d."status" = 'APPROVED' AND ${after(Prisma.sql`d."updatedAt"`, Prisma.sql`d."id"`, p)}
      ORDER BY d."updatedAt", d."id" LIMIT ${limit}`;
  }

  /** Locked months: what FarmX's own stock was worth in each warehouse, by the method of that month. */
  valuations(p: FeedPosition, limit: number): Promise<FeedRow[]> {
    const id = Prisma.sql`('00000000-0000-0000-0000-0000' || replace(m."period", '-', '') || '00')::uuid`;
    return this.db.$queryRaw`
      SELECT ${id} AS "id", m."lockedAt" AS "updatedAt", m."period", m."method", COALESCE((SELECT jsonb_agg(w) FROM (
        SELECT s."warehouseId", SUM(s."qty")::int AS "units", SUM(s."basisMissingQty")::int AS "unitsWithoutCost",
          COALESCE(SUM(CASE WHEN m."method" = 'FIFO' THEN s."fifoValuePaise" ELSE s."wacValuePaise" END), 0)::bigint AS "valuePaise"
        FROM "warehouse_valuation_snapshots" s WHERE s."period" = m."period" GROUP BY 1) w), '[]') AS "warehouses"
      FROM "warehouse_valuation_periods" m
      WHERE m."status" = 'LOCKED' AND ${after(Prisma.sql`m."lockedAt"`, id, p)}
      ORDER BY m."lockedAt", m."period" LIMIT ${limit}`;
  }

  /**
   * Stock-transfer invoices (two GSTINs) of goods that left (sent without a FarmX trip: that arrived);
   * before that they can be cancelled.
   * shortcut: reads the invoices of all transfers (a few thousand a year); index the time when it is slow.
   */
  transferInvoices(p: FeedPosition, limit: number): Promise<FeedRow[]> {
    const left = Prisma.sql`COALESCE(t."departedAt", t."receivedAt")`;
    return this.db.$queryRaw`
      SELECT d."id", ${left} AS "updatedAt", d."docNo", t."trNo", t."sourceWarehouseId", t."destWarehouseId",
        d."sourceGstin", d."destGstin", d."valuePaise", d."taxPaise", d."issuedAt", d."ewayNo", d."lines"
      FROM "warehouse_transfer_docs" d JOIN "warehouse_transfers" t ON t."id" = d."transferId"
      WHERE d."kind" = 'STI' AND d."status" = 'ISSUED' AND ${after(left, Prisma.sql`d."id"`, p)}
      ORDER BY ${left}, d."id" LIMIT ${limit}`;
  }

  /**
   * What FarmX loses or claims on goods outside a vendor's title events. LOSS = its own units that are
   * gone (a write-off, a count, a transfer, a delivery); left out: units rejected at receipt (their debit
   * note says it) and the opening stock take. CLAIM = units the logistics partner damaged; the loss
   * itself follows with their write-off.
   */
  stockLosses(p: FeedPosition, limit: number): Promise<StockLossRow[]> {
    // Every source is cut to the page before they are merged.
    const part = (at: Prisma.Sql, id: Prisma.Sql, rest: Prisma.Sql) =>
      Prisma.sql`(SELECT ${id} AS "id", ${at} AS "updatedAt", ${rest} AND ${after(at, id, p)} ORDER BY 2, 1 LIMIT ${limit})`;
    const written = part(
      Prisma.sql`m."createdAt"`,
      Prisma.sql`m."id"`,
      Prisma.sql`'LOSS' AS "kind", m."refNo" AS "no", m."reason", m."warehouseId",
          COALESCE(t."sourceWarehouseId", m."warehouseId") AS "costAt",
          CASE WHEN c."liableParty" = 'CARRIER' THEN 'LOGISTICS' ELSE 'FARMX' END AS "borneBy",
          jsonb_build_array(jsonb_build_object('variantId', m."variantId", 'qty', m."qty", 'unitCostPaise',
            (SELECT l."unitCostPaise" FROM "warehouse_write_off_lines" l
              WHERE m."refType" = 'WRITE_OFF' AND l."writeOffId" = m."refId" AND l."ownerType" = 'FARMX' LIMIT 1))) AS "lines"
        FROM "warehouse_stock_movements" m
        LEFT JOIN "warehouse_transfer_claims" c ON m."refType" = 'TRANSFER' AND c."claimNo" = m."refNo"
        LEFT JOIN "warehouse_transfers" t ON t."id" = c."transferId"
        WHERE m."toStatus" = 'WRITTEN_OFF' AND m."ownerType" = 'FARMX' AND m."refType" NOT IN ('DSP', 'CUTOVER')`,
    );
    const delivery = part(
      Prisma.sql`c."decidedAt"`,
      Prisma.sql`c."id"`,
      Prisma.sql`'LOSS', c."caseNo", c."reason", c."warehouseId", c."warehouseId",
          CASE WHEN c."borneBy" = 'LOGISTICS' THEN 'LOGISTICS' ELSE 'FARMX' END,
          (SELECT jsonb_agg(jsonb_build_object('variantId', l->'variantId', 'qty', l->'qty', 'unitCostPaise', NULL))
            FROM jsonb_array_elements(c."lines") l WHERE l->>'ownerType' = 'FARMX')
        FROM "warehouse_loss_cases" c
        WHERE c."status" = 'CONFIRMED' AND c."lines" @> '[{"ownerType": "FARMX"}]'`,
    );
    const transfer = part(
      Prisma.sql`c."decidedAt"`,
      Prisma.sql`c."id"`,
      Prisma.sql`'CLAIM', c."claimNo", c."reason", t."destWarehouseId", t."sourceWarehouseId", 'LOGISTICS', d."lines"
        FROM "warehouse_transfer_claims" c
        JOIN "warehouse_transfers" t ON t."id" = c."transferId"
        CROSS JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object('variantId', tl."variantId", 'qty', cl."qty", 'unitCostPaise', NULL)) AS "lines"
          FROM "warehouse_transfer_claim_lines" cl
          JOIN "warehouse_transfer_lines" tl ON tl."transferId" = c."transferId" AND tl."lineNo" = cl."lineNo"
          WHERE cl."claimId" = c."id" AND cl."type" = 'DAMAGED') d
        WHERE c."status" = 'APPROVED' AND c."liableParty" = 'CARRIER' AND d."lines" IS NOT NULL`,
    );
    const returned = part(
      Prisma.sql`r."updatedAt"`,
      Prisma.sql`(u->>'id')::uuid`,
      Prisma.sql`'CLAIM', r."returnNo", NULL, r."warehouseId", r."warehouseId", 'LOGISTICS',
          jsonb_build_array(jsonb_build_object('variantId', u->'variantId', 'qty', u->'qty', 'unitCostPaise', NULL))
        FROM "warehouse_returns" r
        CROSS JOIN LATERAL jsonb_array_elements(r."units") u
        JOIN "warehouse_lot_allocations" a ON a."id" = (u->>'allocationId')::uuid
        JOIN "warehouse_stock_positions" s ON s."id" = a."positionId" AND s."ownerType" = 'FARMX'
        WHERE r."units" @> '[{"borneBy": "LOGISTICS"}]' AND u->>'borneBy' = 'LOGISTICS'`,
    );
    return this.db.$queryRaw`
      SELECT * FROM (${written} UNION ALL ${delivery} UNION ALL ${transfer} UNION ALL ${returned}) x
      ORDER BY x."updatedAt", x."id" LIMIT ${limit}`;
  }

  vendorMaster(p: FeedPosition, limit: number) {
    return this.db.wmsVendor.findMany({
      where: feedWhere(p),
      orderBy: FEED_ORDER,
      take: limit,
      select: { id: true, code: true, name: true, gstin: true, status: true, updatedAt: true },
    });
  }
}
