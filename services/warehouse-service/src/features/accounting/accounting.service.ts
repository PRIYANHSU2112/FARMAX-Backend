import { isSuperAdmin } from '@farmx/common/auth';
import { ConflictError, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { FeedPosition } from '@farmx/common/feeds';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import type { PageResult } from '../../middleware/paging.js';
import type { InvoiceRecord } from './accounting.repository.js';
import {
  INVOICE_STATUSES,
  type CaptureInput,
  type DocumentsQuery,
  type HistoryEntry,
  type InvoiceLine,
  type InvoiceStatus,
  type StoredDoc,
} from './accounting.types.js';

const conflict = (reason: string, message: string) => new ConflictError(message, { details: { reason } });
const stale = () => conflict('VERSION_CONFLICT', 'The invoice was changed by someone else; reload and retry');
const MAX_ROWS = 500;

const listRow = (r: InvoiceRecord) => ({
  id: r.id,
  docNo: r.docNo,
  warehouseId: r.warehouseId,
  receivingId: r.receivingId,
  rcvNo: r.rcvNo,
  grnNos: r.grnNos,
  vendorId: r.vendorId,
  vendorName: r.vendorName,
  invoiceNo: r.invoiceNo,
  invoiceDate: r.invoiceDate.toISOString().slice(0, 10),
  totalPaise: Number(r.totalPaise),
  hasDiscrepancy: r.hasDiscrepancy,
  status: r.status as InvoiceStatus,
  capturedAt: r.capturedAt.toISOString(),
  version: r.version,
});

/**
 * D-78 D5 supplier invoice per posted GRN (N44–N49). The warehouse captures the invoice
 * (inventory.receive) and it is matched line by line against GRN accepted units and PO rates;
 * finance verifies (accounting.verify, not the capturer) and posts (accounting.post, not the
 * capturer). A rejected invoice is captured again on the same receiving.
 */
export class AccountingService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'accountingRepository'
      | 'receivingService'
      | 'stockService'
      | 'valuationService'
      | 'mediaClient'
      | 'auditService'
      | 'runInTransaction'
    >,
  ) {}

  /** D-84: lost and claimed units with their cost and GST rate, for the books. */
  async stockLosses(p: FeedPosition, limit: number) {
    const rows = await this.deps.accountingRepository.stockLosses(p, limit);
    const variantIds = [...new Set(rows.flatMap((r) => r.lines.map((l) => l.variantId)))];
    const [costs, variants] = await Promise.all([
      this.deps.valuationService.unitCosts([...new Set(rows.map((r) => r.costAt))], variantIds),
      this.deps.stockService.projection(variantIds),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    return rows.map((r) => ({
      ...r,
      lines: r.lines.map((l) => ({
        ...l,
        sku: v.get(l.variantId)?.sku ?? null,
        gstRateBp: Math.round(Number(v.get(l.variantId)?.gstRate ?? 0) * 100),
        // A product never bought has no cost: nothing to book.
        unitCostPaise: l.unitCostPaise ?? Math.round(Number(costs.get(`${r.costAt}:${l.variantId}`)?.rupees ?? 0) * 100),
      })),
    }));
  }

  /** N46: capture (or re-capture after a rejection). Idempotency-Key replays return the same invoice. */
  async capture(caller: Caller, receivingId: string, key: string, input: CaptureInput) {
    const prior = await this.deps.accountingRepository.byKey(key);
    if (prior !== null) return this.detail(caller, prior.id);
    const facts = await this.deps.receivingService.invoiceFacts(caller, receivingId, 'inventory.receive');
    if (facts.status !== 'GRN_POSTED') throw conflict('GRN_NOT_POSTED', 'Post the GRN before capturing the invoice');
    if (facts.vendorId === null) throw conflict('NO_VENDOR', 'This receiving has no vendor');
    const vendorId = facts.vendorId;
    const grn = new Map(facts.lines.map((l) => [l.variantId, l]));
    input.lines.forEach((l, i) => {
      if (!grn.has(l.variantId))
        throw new ValidationError([{ path: `body.lines[${String(i)}].variantId`, message: 'is not on this GRN' }]);
    });
    const docs: StoredDoc[] = input.documents.map((r, i) => {
      const f = this.deps.mediaClient.verify(r, caller.userId, `body.documents[${String(i)}]`, 'wms_document');
      return { mediaKey: f.key, mime: f.mime, sizeBytes: f.size, fileName: f.fileName ?? null };
    });
    const names = new Map(
      (await this.deps.stockService.projection(facts.lines.map((l) => l.variantId))).map((v) => [v.variantId, v]),
    );
    const invoiced = new Map(input.lines.map((l) => [l.variantId, l]));
    // Every GRN variant is listed: one missing from the invoice is a full quantity difference.
    const lines: InvoiceLine[] = facts.lines.map((g) => {
      const l = invoiced.get(g.variantId);
      const qty = l?.qty ?? 0;
      const rate = l?.ratePaise ?? 0;
      return {
        variantId: g.variantId,
        sku: names.get(g.variantId)?.sku ?? null,
        name: names.get(g.variantId)?.name ?? null,
        grnQty: g.acceptedQty,
        invoiceQty: qty,
        qtyDiff: qty - g.acceptedQty,
        poRatePaise: g.poRatePaise,
        ratePaise: rate,
        rateDiffPaise: g.poRatePaise === null || l === undefined ? null : rate - g.poRatePaise,
        amountPaise: qty * rate,
      };
    });
    const taxable = lines.reduce((s, l) => s + l.amountPaise, 0);
    const grnValue = lines.every((l) => l.poRatePaise !== null)
      ? lines.reduce((s, l) => s + l.grnQty * (l.poRatePaise ?? 0), 0)
      : null;
    const hasDiscrepancy = lines.some((l) => l.qtyDiff !== 0 || (l.rateDiffPaise ?? 0) !== 0);
    const now = new Date();
    const fields = {
      vendorName: facts.vendorName,
      grnNos: facts.grnNos,
      invoiceNo: input.invoiceNo,
      invoiceDate: new Date(`${input.invoiceDate}T00:00:00.000Z`),
      lines: lines as unknown as object,
      taxablePaise: BigInt(taxable),
      taxPaise: BigInt(input.taxPaise),
      totalPaise: BigInt(taxable + input.taxPaise),
      grnValuePaise: grnValue === null ? null : BigInt(grnValue),
      hasDiscrepancy,
      documents: docs as unknown as object,
      capturedBy: caller.userId,
      capturedAt: now,
      createKey: key,
    };
    const id = await this.deps.runInTransaction(async (tx) => {
      const existing = await this.deps.accountingRepository.lockByReceiving(tx, receivingId);
      if (existing !== null && existing.status !== 'REJECTED')
        throw conflict('INVOICE_EXISTS', `Invoice ${existing.docNo} is already captured for this GRN`);
      if (await this.deps.accountingRepository.numberTaken(tx, vendorId, input.invoiceNo, existing?.id))
        throw conflict('DUPLICATE_INVOICE', `Invoice ${input.invoiceNo} of this vendor is already captured`);
      const entry = (action: HistoryEntry['action']): HistoryEntry => ({ action, by: caller.userId, at: now.toISOString(), note: null });
      let invoiceId: string;
      if (existing === null) {
        const row = await this.deps.accountingRepository.insert(tx, {
          ...fields,
          docNo: await this.deps.stockService.nextDocNo(tx, 'SI'),
          warehouseId: facts.warehouseId,
          receivingId,
          vendorId,
          rcvNo: facts.rcvNo,
          history: [entry('CAPTURED')] as unknown as object,
        });
        invoiceId = row.id;
      } else {
        const ok = await this.deps.accountingRepository.update(
          tx,
          existing.id,
          { version: existing.version, statuses: ['REJECTED'] },
          {
            ...fields,
            status: 'PENDING',
            verifiedBy: null,
            verifiedAt: null,
            verifyNote: null,
            history: [...(existing.history as unknown as HistoryEntry[]), entry('RESUBMITTED')] as unknown as object,
          },
        );
        if (!ok) throw stale();
        invoiceId = existing.id;
      }
      await this.deps.auditService.record(
        tx,
        { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
        {
          action: existing === null ? 'supplier_invoice.captured' : 'supplier_invoice.resubmitted',
          targetType: 'supplier_invoice',
          targetId: invoiceId,
          after: { receivingId, invoiceNo: input.invoiceNo, totalPaise: taxable + input.taxPaise, hasDiscrepancy },
        },
      );
      return invoiceId;
    });
    return this.detail(caller, id);
  }

  /** N44: document ledger (numbered pages + exact total) with the status donut and pending-invoice KPI. */
  async documents(caller: Caller, q: DocumentsQuery) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const scope = q.warehouseId === undefined ? caller.access.scope('inventory.view') : [q.warehouseId];
    const skip = (q.page - 1) * q.limit;
    if (skip >= MAX_ROWS) throw new ValidationError([{ path: 'query.page', message: `is deeper than ${String(MAX_ROWS)} rows; narrow the filters` }]);
    const repo = this.deps.accountingRepository;
    const [[rows, total], byStatus, live, posted] = await Promise.all([
      repo.page({ warehouseIds: scope, ...(q.status === undefined ? {} : { status: q.status }), ...(q.q === undefined ? {} : { q: q.q }) }, skip, q.limit),
      repo.byStatus(scope),
      repo.live(scope),
      this.deps.receivingService.postedVendorGrns(scope),
    ]);
    const page: PageResult<ReturnType<typeof listRow>> = {
      items: rows.map(listRow),
      nextCursor: null,
      limit: q.limit,
      page: q.page,
      total,
      totalIsEstimate: false,
    };
    return {
      page,
      summary: {
        byStatus: Object.fromEntries(INVOICE_STATUSES.map((s) => [s, byStatus.get(s) ?? 0])),
        pendingInvoice: Math.max(0, posted - live),
      },
    };
  }

  /** N45: one invoice with its GRN match, documents (signed URLs) and timeline. */
  async detail(caller: Caller, id: string) {
    const r = await this.visible(caller, id);
    const docs = r.documents as unknown as StoredDoc[];
    const urls = await this.deps.mediaClient.signRead(docs.map((d) => d.mediaKey));
    return {
      ...listRow(r),
      lines: r.lines as unknown as InvoiceLine[],
      taxablePaise: Number(r.taxablePaise),
      taxPaise: Number(r.taxPaise),
      grnValuePaise: r.grnValuePaise === null ? null : Number(r.grnValuePaise),
      valueDiffPaise: r.grnValuePaise === null ? null : Number(r.taxablePaise - r.grnValuePaise),
      documents: docs.map((d) => ({ mime: d.mime, sizeBytes: d.sizeBytes, fileName: d.fileName, url: urls[d.mediaKey] ?? null })),
      history: r.history as unknown as HistoryEntry[],
      capturedBy: r.capturedBy,
      verifiedBy: r.verifiedBy,
      verifiedAt: r.verifiedAt?.toISOString() ?? null,
      verifyNote: r.verifyNote,
      postedBy: r.postedBy,
      postedAt: r.postedAt?.toISOString() ?? null,
      rejectedBy: r.rejectedBy,
      rejectedAt: r.rejectedAt?.toISOString() ?? null,
      rejectReason: r.rejectReason,
    };
  }

  /** N47: PENDING → VERIFIED. A discrepancy needs a note. */
  verify(caller: Caller, id: string, b: { expectedVersion: number; note?: string | null }) {
    return this.move(caller, id, b.expectedVersion, 'accounting.verify', ['PENDING'], (r, now) => {
      if (r.hasDiscrepancy && (b.note ?? '') === '')
        throw new ValidationError([{ path: 'body.note', message: 'is required when the invoice does not match the GRN' }]);
      return {
        action: 'VERIFIED',
        note: b.note ?? null,
        data: { status: 'VERIFIED', verifiedBy: caller.userId, verifiedAt: now, verifyNote: b.note ?? null },
      };
    });
  }

  /** N48: VERIFIED → POSTED (Approve & Post). */
  approve(caller: Caller, id: string, b: { expectedVersion: number; note?: string | null }) {
    return this.move(caller, id, b.expectedVersion, 'accounting.post', ['VERIFIED'], (_r, now) => ({
      action: 'POSTED',
      note: b.note ?? null,
      data: { status: 'POSTED', postedBy: caller.userId, postedAt: now },
    }));
  }

  /** N49: PENDING | VERIFIED → REJECTED (the warehouse captures it again). */
  reject(caller: Caller, id: string, b: { expectedVersion: number; reason: string }) {
    return this.move(caller, id, b.expectedVersion, 'accounting.verify', ['PENDING', 'VERIFIED'], (_r, now) => ({
      action: 'REJECTED',
      note: b.reason,
      data: { status: 'REJECTED', rejectedBy: caller.userId, rejectedAt: now, rejectReason: b.reason },
    }));
  }

  private async move(
    caller: Caller,
    id: string,
    expectedVersion: number,
    key: string,
    from: readonly InvoiceStatus[],
    step: (
      r: InvoiceRecord,
      now: Date,
    ) => { action: HistoryEntry['action']; note: string | null; data: Record<string, unknown> },
  ) {
    const r = await this.visible(caller, id);
    caller.access.require(key, r.warehouseId);
    if (r.version !== expectedVersion) throw stale();
    if (!from.includes(r.status as InvoiceStatus))
      throw conflict('INVALID_STATE', `The invoice is ${r.status}`);
    // Segregation of duties: finance never decides on an invoice it captured.
    if (r.capturedBy === caller.userId && !isSuperAdmin(caller))
      throw new ConflictError('Someone else decides on an invoice you captured', { details: { reason: 'SAME_USER' } });
    const now = new Date();
    const s = step(r, now);
    const history = [...(r.history as unknown as HistoryEntry[]), { action: s.action, by: caller.userId, at: now.toISOString(), note: s.note }];
    await this.deps.runInTransaction(async (tx) => {
      const ok = await this.deps.accountingRepository.update(tx, id, { version: expectedVersion, statuses: from }, {
        ...s.data,
        history: history as unknown as object,
      });
      if (!ok) throw stale();
      await this.deps.auditService.record(
        tx,
        { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
        {
          action: `supplier_invoice.${s.action.toLowerCase()}`,
          targetType: 'supplier_invoice',
          targetId: id,
          before: { status: r.status },
          after: { status: s.data.status },
          reason: s.note,
        },
      );
    });
    return this.detail(caller, id);
  }

  private async visible(caller: Caller, id: string): Promise<InvoiceRecord> {
    const r = await this.deps.accountingRepository.find(id);
    if (r === null || !caller.access.can('inventory.view', r.warehouseId)) throw new NotFoundError('Supplier invoice');
    return r;
  }
}
