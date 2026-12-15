import { type Tx, withPrismaErrors } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { InvoiceStatus } from './accounting.types.js';

export type InvoiceRecord = Prisma.WmsSupplierInvoiceGetPayload<object>;
export type InvoiceInsert = Omit<Prisma.WmsSupplierInvoiceUncheckedCreateInput, 'id' | 'createdAt' | 'updatedAt'>;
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
        this.db.wmsSupplierInvoice.findMany({ where, orderBy: [{ capturedAt: 'desc' }, { id: 'desc' }], skip, take }),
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
    return withPrismaErrors(() => this.db.wmsSupplierInvoice.findUnique({ where: { createKey: key } }));
  }

  /** Row lock: serialises capture / resubmission of one receiving. */
  async lockByReceiving(tx: Tx, receivingId: string): Promise<InvoiceRecord | null> {
    const ids = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "warehouse_supplier_invoices" WHERE "receivingId" = ${receivingId}::uuid FOR UPDATE`;
    const id = ids[0]?.id;
    return id === undefined ? null : tx.wmsSupplierInvoice.findUnique({ where: { id } });
  }

  /** Another live (non-rejected) invoice of the vendor with this number. */
  async numberTaken(tx: Tx, vendorId: string, invoiceNo: string, exceptId?: string): Promise<boolean> {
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
}
