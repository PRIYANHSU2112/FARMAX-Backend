import { FEED_ORDER, type FeedPosition, feedWhere } from '@farmx/common/feeds';
import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { InvoiceStatus } from './accounting.types.js';

export type InvoiceRecord = Prisma.WmsSupplierInvoiceGetPayload<object>;
export type InvoiceInsert = Omit<
  Prisma.WmsSupplierInvoiceUncheckedCreateInput,
  'id' | 'createdAt' | 'updatedAt'
>;
export type InvoiceChange = Prisma.WmsSupplierInvoiceUncheckedUpdateManyInput;

export interface InvoiceFilter {
  warehouseIds: 'ALL' | readonly string[];
  status?: InvoiceStatus;
  q?: string;
}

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
  async dispatches(after: FeedPosition, limit: number) {
    const rows = await this.db.wmsShipment.findMany({
      where: {
        OR: [{ dispatchedAt: { gt: after.at } }, { dispatchedAt: after.at, id: { gt: after.id } }],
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
    return rows.map((s) => ({ ...s, updatedAt: s.dispatchedAt ?? after.at }));
  }

  /** Which vendor supplies which SKU, with the vendor-owned units in stock (all, or of these SKUs). */
  vendorSkus(variantIds?: readonly string[]) {
    return this.db.$queryRaw<
      { vendorId: string; vendorName: string; variantId: string; sku: string | null; qty: number }[]
    >`
      SELECT x."vendorId", v."name" AS "vendorName", x."variantId", p."sku", x.qty FROM (
        SELECT "vendorId", "variantId", SUM(qty)::int AS qty FROM (
          SELECT "vendorId", "variantId", "available" + "reserved" + "picked" + "packed" + "qcHold" AS qty
          FROM "warehouse_stock_positions" WHERE "vendorId" IS NOT NULL AND "ownerType" <> 'FARMX'
          UNION ALL SELECT "vendorId", "variantId", 0 FROM "warehouse_vendor_variants" WHERE "ownershipModel" <> 'FARMX'
        ) s GROUP BY 1, 2
      ) x JOIN "warehouse_vendors" v ON v."id" = x."vendorId"
      LEFT JOIN "warehouse_variant_projection" p ON p."variantId" = x."variantId"
      WHERE ${variantIds === undefined ? Prisma.sql`x.qty > 0` : Prisma.sql`x."variantId" = ANY(${[...variantIds]}::uuid[])`}
      ORDER BY v."name" LIMIT 5000`;
  }

  vendorMaster(after: FeedPosition, limit: number) {
    return this.db.wmsVendor.findMany({
      where: feedWhere(after),
      orderBy: FEED_ORDER,
      take: limit,
      select: { id: true, code: true, name: true, gstin: true, status: true, updatedAt: true },
    });
  }
}
