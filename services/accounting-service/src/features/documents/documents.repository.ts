import { type Tx, cursorArgs } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { toDateColumn } from '../../shared/clock.js';

export type DocumentRow = Prisma.AccDocumentGetPayload<object>;

export const DOCUMENT_TYPES = [
  'SALES_INVOICE',
  'CREDIT_NOTE',
  'SERVICE_INVOICE',
  'OTHER_INVOICE',
  'AD_INVOICE',
  'RECEIPT',
  'REFUND',
  'VENDOR_BILL',
  'SUPPLIER_BILL',
  'DEBIT_NOTE',
  'EXPENSE_BILL',
  'PROVIDER_BILL',
  'SERVICE_FEE',
  'PAYOUT',
  'STATEMENT',
  'TRANSFER',
  'SETTLEMENT',
] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

/**
 * Documents that stay open until money settles them, and the account their amount stands on. What we
 * owe is plus (`duePaise`); a debit note and an invoice of ours are minus.
 */
export const OPEN_ACCOUNT: Partial<Record<DocumentType, string>> = {
  SUPPLIER_BILL: 'SUPPLIER_PAYABLE',
  DEBIT_NOTE: 'SUPPLIER_PAYABLE',
  EXPENSE_BILL: 'EXPENSE_PAYABLE',
  PROVIDER_BILL: 'PROVIDER_PAYABLE',
  OTHER_INVOICE: 'OTHER_RECEIVABLES',
  CREDIT_NOTE: 'OTHER_RECEIVABLES',
};

/** Entries that carry the id of their document in the key. */
const BY_ID: Record<string, DocumentType> = {
  undispatched: 'SALES_INVOICE',
  drvp: 'STATEMENT',
  drvr: 'STATEMENT',
  payret: 'PAYOUT',
  gwr: 'SETTLEMENT',
};
/** Entries only the document names (`meta.keys`): TDS and return of a payout, a bill taken back. */
const NAMED: Record<string, { type?: DocumentType; status?: string }> = {
  rtds: { type: 'PAYOUT' },
  vret: { type: 'PAYOUT' },
  voucher: { status: 'REVERSED' },
};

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
  /** Left out = as it is (a payment for ads gets its party from ads-service). */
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
  /** Bills: what we owe on it, after TDS. What others owe us is minus: a debit note, our invoice. */
  duePaise?: number;
  /** `YYYY-MM-DD` */
  dueOn?: string | null;
  lines?: DocumentLine[];
  /** The other number people look it up by: the vendor's own invoice, the bank UTR. */
  reference?: string | null;
  /**
   * `keys` = source keys of its other entries (a returned payment, TDS); `settles` = the open items
   * it closes once it is approved.
   */
  meta?: Record<string, unknown> & { keys?: string[]; settles?: Settled[] };
  postKey?: string | null;
}

/** A part of an open item that is paid; minus on what others owe us. */
export interface Settled {
  documentId: string;
  paise: number;
}

export interface OpenQuery {
  partyId?: string;
  type?: DocumentType;
  /** PAY = we owe it, RECEIVE = they owe us. */
  side?: 'PAY' | 'RECEIVE';
  dueBy?: string;
  cursor?: string;
  limit: number;
}

export interface DocumentQuery {
  types: readonly DocumentType[];
  section?: string;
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
    { type, refId, docDate, dueOn, lines, meta, ...d }: DocumentInput,
  ): Promise<DocumentRow> {
    const data = {
      ...d,
      docDate: toDateColumn(docDate),
      dueOn: dueOn == null ? null : toDateColumn(dueOn),
      partyName: d.partyName?.slice(0, 160) ?? d.partyName,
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

  /** Whose document it is, learned from another service; null = no such document yet. */
  async setParty(
    tx: Tx,
    type: DocumentType,
    refId: string,
    partyId: string,
    partyName: string,
  ): Promise<DocumentRow | null> {
    const [row] = await tx.accDocument.updateManyAndReturn({
      where: { type, refId },
      data: { partyId, partyName: partyName.slice(0, 160) },
    });
    return row ?? null;
  }

  async setStatus(tx: Tx, id: string, status: string): Promise<void> {
    await tx.accDocument.updateMany({ where: { id, status: { not: status } }, data: { status } });
  }

  byRef(refId: string): Promise<DocumentRow | null> {
    return this.db.accDocument.findFirst({ where: { refId } });
  }

  /** The entries a document made: its own, the month-end GST entry of an invoice, those it names. */
  entriesOf(d: DocumentRow) {
    const keys = [
      d.postKey,
      `undispatched:${d.refId}`,
      ...((d.meta as { keys?: string[] }).keys ?? []),
    ].filter((k): k is string => k !== null);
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
    const [prefix = '', id = ''] = sourceKey.split(':');
    const type = BY_ID[prefix];
    const named = NAMED[prefix];
    return this.db.accDocument.findFirst({
      where:
        type !== undefined
          ? { type, refId: id }
          : {
              OR: [
                { postKey: sourceKey },
                ...(named === undefined
                  ? []
                  : [{ ...named, meta: { path: ['keys'], array_contains: [sourceKey] } }]),
              ],
            },
      select: { type: true, refId: true, docNo: true },
    });
  }

  // ── open items ──

  /** What stands open per kind and party (+ we owe it, − they owe us). */
  async openTotals(): Promise<{ type: DocumentType; partyId: string | null; paise: number }[]> {
    const rows = await this.db.$queryRaw<
      { type: DocumentType; partyId: string | null; paise: string }[]
    >`
      SELECT "type", "partyId", SUM("duePaise" - "paidPaise")::text AS "paise" FROM "acc_documents"
      WHERE "duePaise" <> "paidPaise" GROUP BY 1, 2`;
    return rows.map((r) => ({ ...r, paise: Number(r.paise) }));
  }

  /** Bills not paid, debit notes not used, invoices of ours nobody paid yet; the oldest first. */
  open(q: OpenQuery): Promise<DocumentRow[]> {
    const { fields } = this.db.accDocument;
    return this.db.accDocument.findMany({
      where: {
        type: q.type,
        partyId: q.partyId,
        NOT: { duePaise: { equals: fields.paidPaise } },
        duePaise: q.side === undefined ? undefined : q.side === 'PAY' ? { gt: 0 } : { lt: 0 },
        dueOn: q.dueBy === undefined ? undefined : { lte: toDateColumn(q.dueBy) },
      },
      orderBy: [{ docDate: 'asc' }, { id: 'asc' }],
      ...cursorArgs(q),
    });
  }

  /** Bills with GST from this day or before that are not paid: their input GST is at risk. */
  unpaidBills(tx: Tx, until: string): Promise<DocumentRow[]> {
    return tx.accDocument.findMany({
      where: {
        duePaise: { gt: 0 },
        NOT: { duePaise: { equals: this.db.accDocument.fields.paidPaise } },
        docDate: { lte: toDateColumn(until) },
        OR: [{ cgstPaise: { gt: 0 } }, { igstPaise: { gt: 0 } }],
      },
      orderBy: { docDate: 'asc' },
      take: 200,
    });
  }

  /** A debit note of ours to a supplier, and the vendor charges that name it. */
  debitNote(tx: Tx, no: string, supplierId: string, vendorId: string): Promise<DocumentRow[]> {
    return tx.accDocument.findMany({
      where: {
        type: 'DEBIT_NOTE',
        OR: [
          { section: 'SUPPLIER', docNo: no, partyId: supplierId },
          { section: 'DEBIT_NOTE', reference: no, partyId: vendorId },
        ],
      },
    });
  }

  async setMeta(tx: Tx, id: string, meta: DocumentInput['meta']): Promise<void> {
    await tx.accDocument.update({ where: { id }, data: { meta: meta as Prisma.InputJsonValue } });
  }

  byIds(tx: Tx, ids: readonly string[]): Promise<DocumentRow[]> {
    return tx.accDocument.findMany({ where: { id: { in: [...ids] } } });
  }

  /**
   * Counts a part of an open item as paid (minus = open again). False when less than that is open:
   * somebody else was faster.
   */
  async settle(tx: Tx, { documentId, paise }: Settled): Promise<boolean> {
    const n = await tx.$executeRaw`
      UPDATE "acc_documents" SET "paidPaise" = "paidPaise" + ${paise}::bigint, "updatedAt" = now()
      WHERE "id" = ${documentId}::uuid
        AND "paidPaise" + ${paise}::bigint BETWEEN LEAST("duePaise", 0) AND GREATEST("duePaise", 0)`;
    return n > 0;
  }

  /** A bill taken back by a second entry: nothing is owed on it any more. False when a payment uses it. */
  async reverse(tx: Tx, type: DocumentType, refId: string, entryKey: string): Promise<boolean> {
    const n = await tx.$executeRaw`
      UPDATE "acc_documents" SET "status" = 'REVERSED', "duePaise" = 0, "updatedAt" = now(),
        "meta" = "meta" || jsonb_build_object('keys', COALESCE("meta"->'keys', '[]'::jsonb) || to_jsonb(${entryKey}::text))
      WHERE "type" = ${type} AND "refId" = ${refId} AND "paidPaise" = 0`;
    return n > 0;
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

  /** What a register shows; its totals follow the same filter. */
  private inRegister(q: Omit<DocumentQuery, 'cursor' | 'limit' | 'q'>) {
    const day = (v: string | undefined) => (v === undefined ? undefined : toDateColumn(v));
    return {
      type: { in: [...q.types] },
      section: q.section,
      docDate: { gte: day(q.from), lte: day(q.to) },
      partyId: q.partyId,
      gstin: q.gstin,
      warehouseId: q.warehouseId,
      status: q.status,
    };
  }

  list(q: DocumentQuery): Promise<(Omit<DocumentRow, 'lines'> & { journalId: string | null })[]> {
    return this.db.accDocument
      .findMany({
        where: {
          ...this.inRegister(q),
          ...(q.q === undefined
            ? {}
            : {
                OR: [
                  { docNo: { equals: q.q, mode: 'insensitive' as const } },
                  { orderNo: { equals: q.q, mode: 'insensitive' as const } },
                  { reference: { equals: q.q, mode: 'insensitive' as const } },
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
    const rows = await this.db.accDocument.groupBy({
      by: ['type'],
      where: this.inRegister(q),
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

  /**
   * What was bought from a seller this year up to a day, before GST: goods of a vendor sold for them
   * and goods bought for ourselves.
   */
  async bought(tx: Tx, sellerId: string, from: string, to: string): Promise<number> {
    const r = await tx.accDocument.aggregate({
      where: {
        type: { in: ['VENDOR_BILL', 'SUPPLIER_BILL'] },
        docDate: { gte: toDateColumn(from), lte: toDateColumn(to) },
        partyId: {
          in: (
            await tx.accParty.findMany({
              where: { refId: sellerId, type: { in: ['VENDOR', 'SUPPLIER'] } },
              select: { id: true },
            })
          ).map((p) => p.id),
        },
      },
      _sum: { taxablePaise: true },
    });
    return Number(r._sum.taxablePaise ?? 0);
  }

  /** Invoices of a month whose goods had not left by its end, still standing on the last day. */
  undispatched(tx: Tx, from: Date, to: Date): Promise<DocumentRow[]> {
    return tx.$queryRaw<DocumentRow[]>`
      SELECT d.* FROM "acc_documents" d
      LEFT JOIN "acc_dispatch_drafts" s ON s."shipmentId" = d."shipmentId"
      WHERE d."type" = 'SALES_INVOICE' AND d."docDate" >= ${from} AND d."docDate" <= ${to}
        AND d."shipmentId" IS NOT NULL
        AND NOT (s."dispatchedAt" IS NOT NULL AND (s."dispatchedAt" + interval '330 minutes')::date <= ${to}
          AND (s."invoiceNo" IN ('', d."docNo") OR (d."meta"->>'issuedAt')::timestamptz > s."dispatchedAt" AT TIME ZONE 'UTC'))
        AND NOT EXISTS (SELECT 1 FROM "acc_documents" c WHERE c."originalRef" = d."refId" AND c."type" = 'CREDIT_NOTE'
          AND c."docDate" <= ${to})
      ORDER BY d."docDate", d."id"`;
  }
}
