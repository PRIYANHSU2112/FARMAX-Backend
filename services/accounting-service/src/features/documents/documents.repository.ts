import { type Tx, cursorArgs } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { toDateColumn } from '../../shared/clock.js';

export type DocumentRow = Prisma.AccDocumentGetPayload<object>;

export const DOCUMENT_TYPES = [
  'SALES_INVOICE',
  'CREDIT_NOTE',
  'DELIVERY_INVOICE',
  'SERVICE_INVOICE',
  'AD_INVOICE',
  'RECEIPT',
  'REFUND',
  'VENDOR_BILL',
  'SUPPLIER_BILL',
  'DEBIT_NOTE',
  'EXPENSE_BILL',
  'PROVIDER_BILL',
  'PAYOUT',
  'STATEMENT',
  'TRANSFER',
] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

/** One line of a document, as every register shows it. */
export interface DocumentLine {
  kind?: string;
  sku?: string | null;
  variantId?: string | null;
  description: string;
  hsnSac?: string | null;
  qty?: number;
  gstRateBp?: number;
  taxablePaise: number;
  cgstPaise?: number;
  sgstPaise?: number;
  igstPaise?: number;
  totalPaise: number;
}

export interface DocumentInput {
  type: DocumentType;
  refId: string;
  docNo: string;
  /** `YYYY-MM-DD` */
  docDate: string;
  status: string;
  partyId?: string | null;
  partyName?: string | null;
  partyGstin?: string | null;
  gstin?: string | null;
  placeOfSupply?: string | null;
  section?: string | null;
  originalRef?: string | null;
  orderId?: string | null;
  orderNo?: string | null;
  shipmentId?: string | null;
  warehouseId?: string | null;
  taxablePaise?: number;
  cgstPaise?: number;
  sgstPaise?: number;
  igstPaise?: number;
  roundOffPaise?: number;
  totalPaise: number;
  lines?: DocumentLine[];
  meta?: Record<string, unknown>;
  postKey?: string | null;
}

export interface DocumentQuery {
  types: readonly DocumentType[];
  q?: string;
  from?: string;
  to?: string;
  partyId?: string;
  gstin?: string;
  warehouseId?: string;
  status?: string;
  cursor?: string;
  limit: number;
}

/** Only place that touches `acc_documents`. */
export class DocumentsRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  /** Writes the document as its owner has it now (one row per type + owner id). */
  async put(
    tx: Tx,
    { type, refId, docDate, lines, meta, ...d }: DocumentInput,
  ): Promise<DocumentRow> {
    const data = {
      ...d,
      docDate: toDateColumn(docDate),
      partyName: d.partyName?.slice(0, 160) ?? null,
      lines: (lines ?? []) as unknown as Prisma.InputJsonValue,
      meta: (meta ?? {}) as Prisma.InputJsonValue,
    };
    return tx.accDocument.upsert({
      where: { type_refId: { type, refId } },
      create: { type, refId, ...data },
      update: data,
    });
  }

  one(tx: Tx | undefined, type: DocumentType, refId: string): Promise<DocumentRow | null> {
    return (tx ?? this.db).accDocument.findUnique({ where: { type_refId: { type, refId } } });
  }

  byRef(refId: string): Promise<DocumentRow | null> {
    return this.db.accDocument.findFirst({ where: { refId } });
  }

  /** The entries a document made: its own, and the month-end GST entry of an invoice. */
  entriesOf(d: DocumentRow) {
    const keys = [d.postKey, `undispatched:${d.refId}`].filter((k): k is string => k !== null);
    return this.db.accJournal.findMany({
      where: { sourceKey: { in: keys } },
      orderBy: { entryDate: 'asc' },
      include: {
        lines: {
          orderBy: { lineNo: 'asc' },
          include: {
            account: { select: { code: true, name: true } },
            party: { select: { name: true } },
          },
        },
      },
    });
  }

  /** Which document an entry comes from (opens the details from a ledger line). */
  behind(sourceKey: string) {
    return this.db.accDocument.findFirst({
      where: { postKey: sourceKey },
      select: { type: true, refId: true, docNo: true },
    });
  }

  /** The invoices of a shipment, now that its warehouse is known. */
  async ofShipment(tx: Tx, shipmentId: string, warehouseId: string): Promise<DocumentRow[]> {
    await tx.accDocument.updateMany({
      where: { shipmentId, warehouseId: null },
      data: { warehouseId },
    });
    return tx.accDocument.findMany({
      where: { shipmentId, type: 'SALES_INVOICE' },
      orderBy: { docDate: 'asc' },
    });
  }

  /** The documents that correct this one (credit notes of an invoice …). */
  correcting(tx: Tx | undefined, refId: string): Promise<DocumentRow[]> {
    return (tx ?? this.db).accDocument.findMany({
      where: { originalRef: refId },
      orderBy: { docDate: 'asc' },
    });
  }

  list(q: DocumentQuery): Promise<(Omit<DocumentRow, 'lines'> & { journalId: string | null })[]> {
    const day = (v: string | undefined) => (v === undefined ? undefined : toDateColumn(v));
    return this.db.accDocument
      .findMany({
        where: {
          type: { in: [...q.types] },
          docDate: { gte: day(q.from), lte: day(q.to) },
          partyId: q.partyId,
          gstin: q.gstin,
          warehouseId: q.warehouseId,
          status: q.status,
          ...(q.q === undefined
            ? {}
            : {
                OR: [
                  { docNo: { equals: q.q, mode: 'insensitive' as const } },
                  { orderNo: { equals: q.q, mode: 'insensitive' as const } },
                  { partyName: { contains: q.q, mode: 'insensitive' as const } },
                ],
              }),
        },
        orderBy: [{ docDate: 'desc' }, { id: 'desc' }],
        ...cursorArgs(q),
        omit: { lines: true },
      })
      .then(async (rows) => {
        const journals = await this.journals(rows.map((r) => r.postKey));
        return rows.map((r) => ({ ...r, journalId: journals.get(r.postKey ?? '') ?? null }));
      });
  }

  /** Journals behind these source keys. */
  async journals(keys: readonly (string | null)[]): Promise<Map<string, string>> {
    const wanted = keys.filter((k): k is string => k !== null);
    if (wanted.length === 0) return new Map();
    const rows = await this.db.accJournal.findMany({
      where: { sourceKey: { in: wanted } },
      select: { id: true, sourceKey: true },
    });
    return new Map(rows.map((r) => [r.sourceKey, r.id]));
  }

  /** Totals of a register over the same filter (the first page shows them). */
  async totals(q: Omit<DocumentQuery, 'cursor' | 'limit' | 'q'>) {
    const day = (v: string | undefined) => (v === undefined ? undefined : toDateColumn(v));
    const rows = await this.db.accDocument.groupBy({
      by: ['type'],
      where: {
        type: { in: [...q.types] },
        docDate: { gte: day(q.from), lte: day(q.to) },
        partyId: q.partyId,
        gstin: q.gstin,
        warehouseId: q.warehouseId,
        status: q.status,
      },
      _count: { _all: true },
      _sum: {
        taxablePaise: true,
        cgstPaise: true,
        sgstPaise: true,
        igstPaise: true,
        totalPaise: true,
      },
    });
    return rows.map((r) => ({
      type: r.type,
      count: r._count._all,
      taxablePaise: Number(r._sum.taxablePaise ?? 0),
      taxPaise:
        Number(r._sum.cgstPaise ?? 0) +
        Number(r._sum.sgstPaise ?? 0) +
        Number(r._sum.igstPaise ?? 0),
      totalPaise: Number(r._sum.totalPaise ?? 0),
    }));
  }

  /** Invoices of a month whose goods had not left by its end, still standing on the last day. */
  undispatched(tx: Tx, from: Date, to: Date): Promise<DocumentRow[]> {
    return tx.$queryRaw<DocumentRow[]>`
      SELECT d.* FROM "acc_documents" d
      LEFT JOIN "acc_dispatch_drafts" s ON s."shipmentId" = d."shipmentId"
      WHERE d."type" = 'SALES_INVOICE' AND d."docDate" >= ${from} AND d."docDate" <= ${to}
        AND (s."dispatchedAt" IS NULL OR s."invoiceNo" <> d."docNo" OR (s."dispatchedAt" + interval '330 minutes')::date > ${to})
        AND NOT EXISTS (SELECT 1 FROM "acc_documents" c WHERE c."originalRef" = d."refId" AND c."type" = 'CREDIT_NOTE'
          AND c."docDate" <= ${to})
      ORDER BY d."docDate", d."id"`;
  }
}
