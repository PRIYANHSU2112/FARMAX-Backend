import { type Tx, cursorArgs } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { istDay } from '../../adapters/clock.js';

export type QuotationRow = Prisma.VndQuotationGetPayload<{ include: { lines: true } }>;
export type QuotationHead = Prisma.VndQuotationGetPayload<object>;
export type QuotationLineRow = QuotationRow['lines'][number];
export type DocumentRow = Prisma.VndPoDocumentGetPayload<object>;
export type DispatchRow = Prisma.VndDispatchGetPayload<object>;
export interface QuotationQuery {
  vendorId?: string;
  status?: string;
  cursor?: string;
  limit: number;
}
const LINES = { lines: { orderBy: { lineNo: 'asc' as const } } };

/** vendor_quotations (+ lines), vendor_po_documents, vendor_dispatches. */
export class ProcurementRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  /** VQT / VDS numbers: YYMM + a per-month sequence (vendor_sequences). */
  async nextNo(tx: Tx, kind: 'VQT' | 'VDS'): Promise<string> {
    const period = istDay().slice(2, 7).replace('-', '');
    const [r] = await tx.$queryRaw<{ n: number }[]>`
      INSERT INTO "vendor_sequences" ("kind", "period", "next") VALUES (${kind}, ${period}, 2)
      ON CONFLICT ("kind", "period") DO UPDATE SET "next" = "vendor_sequences"."next" + 1
      RETURNING ("next" - 1)::int AS "n"`;
    return `${kind}-${period}-${String(r?.n ?? 1).padStart(5, '0')}`;
  }

  // ── quotations ──

  quotation(id: string, tx?: Tx): Promise<QuotationRow | null> {
    return (tx ?? this.db).vndQuotation.findUnique({ where: { id }, include: LINES });
  }

  async lockQuotation(tx: Tx, id: string): Promise<QuotationRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "vendor_quotations" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.quotation(id, tx);
  }

  /** D-79 P10 vendor search: own quotations that became a PO, by quotation / PO request number prefix (≤ 5). */
  searchPos(vendorId: string, q: string) {
    return this.db.vndQuotation.findMany({
      where: { vendorId, poId: { not: null }, OR: [{ quotationNo: { startsWith: q, mode: 'insensitive' } }, { poRequestNo: { startsWith: q, mode: 'insensitive' } }] },
      select: { poId: true, quotationNo: true, poRequestNo: true, status: true },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });
  }

  quotations(q: QuotationQuery): Promise<QuotationHead[]> {
    return this.db.vndQuotation.findMany({
      where: { ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }), ...(q.status === undefined ? {} : { status: q.status }) },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    });
  }

  /** Sale-or-return flags of the quotation each PO was made from (POs not from a quotation are absent). */
  async sorByPo(poIds: readonly string[]): Promise<Map<string, Map<string, boolean>>> {
    if (poIds.length === 0) return new Map();
    const rows = await this.db.vndQuotation.findMany({
      where: { poId: { in: [...poIds] } },
      select: { poId: true, lines: { select: { variantId: true, saleOrReturn: true, state: true } } },
    });
    return new Map(rows.map((r) => [r.poId ?? '', new Map(r.lines.filter((l) => l.state === 'ACCEPTED' || l.state === 'AMENDED').map((l) => [l.variantId, l.saleOrReturn]))]));
  }

  createQuotation(tx: Tx, data: Prisma.VndQuotationUncheckedCreateInput): Promise<QuotationRow> {
    return tx.vndQuotation.create({ data, include: LINES });
  }

  updateQuotation(tx: Tx, id: string, data: Prisma.VndQuotationUncheckedUpdateInput): Promise<QuotationRow> {
    return tx.vndQuotation.update({ where: { id }, data: { ...data, version: { increment: 1 } }, include: LINES });
  }

  async updateLines(tx: Tx, quotationId: string, lines: readonly { lineNo: number; quantity: number; saleOrReturn: boolean; ladder: string | null; state: string }[]): Promise<void> {
    for (const l of lines)
      await tx.vndQuotationLine.update({
        where: { quotationId_lineNo: { quotationId, lineNo: l.lineNo } },
        data: { quantity: l.quantity, saleOrReturn: l.saleOrReturn, ladder: l.ladder, state: l.state },
      });
  }

  /** Daily: open quotations past validUntil (ids, 500 a pass). */
  async expiredIds(today: Date): Promise<{ id: string; status: string }[]> {
    return this.db.vndQuotation.findMany({
      where: { status: { in: ['DRAFT', 'SUBMITTED', 'RETURNED'] }, validUntil: { lt: today } },
      select: { id: true, status: true },
      take: 500,
    });
  }

  /** ACCEPTED quotations whose warehouse PO is not made yet (the sweeper retries). */
  acceptedWithoutPo(): Promise<{ id: string }[]> {
    return this.db.vndQuotation.findMany({ where: { status: 'ACCEPTED', poId: null }, select: { id: true }, take: 50 });
  }

  // ── PO papers ──

  /** Serialises papers and dispatches of one PO (transaction-scoped advisory lock). */
  async lockPo(tx: Tx, poId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`vnd-po:${poId}`}, 0))`;
  }

  documents(poId: string, tx?: Tx): Promise<DocumentRow[]> {
    return (tx ?? this.db).vndPoDocument.findMany({ where: { poId }, orderBy: { uploadedAt: 'desc' }, take: 200 });
  }

  /** Papers waiting for the next dispatch of each PO. */
  pendingDocuments(poIds: readonly string[]): Promise<Pick<DocumentRow, 'poId' | 'type' | 'status'>[]> {
    if (poIds.length === 0) return Promise.resolve([]);
    return this.db.vndPoDocument.findMany({ where: { poId: { in: [...poIds] }, dispatchId: null }, select: { poId: true, type: true, status: true } });
  }

  document(id: string): Promise<DocumentRow | null> {
    return this.db.vndPoDocument.findUnique({ where: { id } });
  }

  pendingDocument(tx: Tx, poId: string, type: string): Promise<DocumentRow | null> {
    return tx.vndPoDocument.findUnique({ where: { pendingKey: `${poId}:${type}` } });
  }

  createDocument(tx: Tx, data: Prisma.VndPoDocumentUncheckedCreateInput): Promise<DocumentRow> {
    return tx.vndPoDocument.create({ data });
  }

  updateDocument(tx: Tx, id: string, data: Prisma.VndPoDocumentUncheckedUpdateInput): Promise<DocumentRow> {
    return tx.vndPoDocument.update({ where: { id }, data });
  }

  /** The pending papers of a PO move to a dispatch. */
  attachDocuments(tx: Tx, poId: string, dispatchId: string): Promise<Prisma.BatchPayload> {
    return tx.vndPoDocument.updateMany({ where: { poId, dispatchId: null }, data: { dispatchId, pendingKey: null } });
  }

  /** A refused dispatch gives its papers back to the next one (a type re-uploaded since stays with the dispatch). */
  async releaseDocuments(tx: Tx, poId: string, dispatchId: string): Promise<void> {
    const docs = await tx.vndPoDocument.findMany({ where: { dispatchId }, select: { id: true, type: true } });
    for (const d of docs) {
      const key = `${poId}:${d.type}`;
      if ((await tx.vndPoDocument.count({ where: { pendingKey: key } })) === 0)
        await tx.vndPoDocument.update({ where: { id: d.id }, data: { dispatchId: null, pendingKey: key, status: 'UPLOADED' } });
    }
  }

  /** Gate result for the papers of one dispatch (one row per type). */
  setDocumentStatus(tx: Tx, dispatchId: string, type: string, status: string, reason: string | null): Promise<Prisma.BatchPayload> {
    return tx.vndPoDocument.updateMany({ where: { dispatchId, type }, data: { status, reason, reviewedAt: new Date() } });
  }

  // ── dispatches ──

  dispatches(poId: string, tx?: Tx): Promise<DispatchRow[]> {
    return (tx ?? this.db).vndDispatch.findMany({ where: { poId }, orderBy: { createdAt: 'asc' }, take: 200 });
  }

  /** Units dispatched (not FAILED) and dispatch counts per PO, for the list. */
  async dispatchTotals(poIds: readonly string[]): Promise<Map<string, { dispatches: number; units: number; failed: number }>> {
    if (poIds.length === 0) return new Map();
    const rows = await this.db.vndDispatch.groupBy({ by: ['poId', 'status'], where: { poId: { in: [...poIds] } }, _count: { _all: true }, _sum: { units: true } });
    const out = new Map<string, { dispatches: number; units: number; failed: number }>();
    for (const r of rows) {
      const t = out.get(r.poId) ?? { dispatches: 0, units: 0, failed: 0 };
      if (r.status === 'FAILED') t.failed += r._count._all;
      else {
        t.dispatches += r._count._all;
        t.units += r._sum.units ?? 0;
      }
      out.set(r.poId, t);
    }
    return out;
  }

  dispatch(id: string): Promise<DispatchRow | null> {
    return this.db.vndDispatch.findUnique({ where: { id } });
  }

  dispatchByAsn(vendorId: string, asnId: string, tx?: Tx): Promise<DispatchRow | null> {
    return (tx ?? this.db).vndDispatch.findFirst({ where: { vendorId, asnId } });
  }

  dispatchByNo(tx: Tx, vendorId: string, dispatchNo: string): Promise<DispatchRow | null> {
    return tx.vndDispatch.findFirst({ where: { vendorId, dispatchNo } });
  }

  createDispatch(tx: Tx, data: Prisma.VndDispatchUncheckedCreateInput): Promise<DispatchRow> {
    return tx.vndDispatch.create({ data });
  }

  updateDispatch(tx: Tx, id: string, data: Prisma.VndDispatchUncheckedUpdateInput): Promise<DispatchRow> {
    return tx.vndDispatch.update({ where: { id }, data });
  }

  /** PENDING dispatches the warehouse has not taken yet (oldest first). */
  pendingDispatches(): Promise<{ id: string }[]> {
    return this.db.vndDispatch.findMany({ where: { status: 'PENDING', attempts: { lt: 50 } }, select: { id: true }, orderBy: { createdAt: 'asc' }, take: 50 });
  }
}
