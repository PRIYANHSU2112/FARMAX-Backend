import { AppError, ConflictError, ErrorCode, NotFoundError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import { renderDocPdf } from '../../adapters/doc-pdf.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import type { DocRow } from './transfers.repository.js';
import { docKindFor, ewayRequired, isEwayNo, lineTax } from './transfers.rules.js';

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const conflict = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...details } });
const rupees = (p: number) => (p / 100).toFixed(2);

interface DocLine {
  lineNo: number;
  variantId: string;
  sku: string | null;
  name: string | null;
  hsnCode: string | null;
  batchNo: string | null;
  qty: number;
  unitPaise: number;
  /** PO = last accepted purchase price (source, else destination); MRP = fallback. */
  costBasis: 'PO' | 'MRP';
  valuePaise: number;
  gstRate: number | null;
  taxPaise: number;
}

/**
 * D-77 W12.08 / W20.05: delivery challan (same GSTIN) or stock-transfer invoice (different GSTIN)
 * of a READY transfer, its PDF, cancel (before departure) and the e-way bill number (entered from
 * the NIC portal; the trip cannot leave without it above the threshold). Values use the last
 * purchase price (the D-76 K5 basis) until W21.09 valuation; STI value basis (Rule 28) needs CA
 * sign-off.
 */
export class TransferDocuments {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'transfersRepository'
      | 'restockRepository'
      | 'valuationService'
      | 'stockService'
      | 'warehousesService'
      | 'runInTransaction'
      | 'auditService'
      | 'config'
      | 'fulfilmentExceptions'
      | 'ewayBills'
    >,
  ) {}

  private get repo() {
    return this.deps.transfersRepository;
  }

  async list(caller: Caller, transferId: string) {
    await this.visible(caller, transferId);
    return { items: (await this.repo.docs(transferId)).map((d) => this.view(d)) };
  }

  async issue(caller: Caller, transferId: string) {
    const t = await this.deps.restockRepository.transfer(transferId);
    if (t === null) throw new NotFoundError('Transfer');
    caller.access.require('inventory.transfer', t.sourceWarehouseId);
    const whs = new Map(
      (await this.deps.warehousesService.findMany([t.sourceWarehouseId, t.destWarehouseId])).map(
        (w) => [w.id, w],
      ),
    );
    const src = whs.get(t.sourceWarehouseId);
    const dst = whs.get(t.destWarehouseId);
    const sg = src?.gstin ?? null;
    const dg = dst?.gstin ?? null;
    const kind = docKindFor(sg, dg);
    if (kind === null || sg === null || dg === null)
      throw conflict('GSTIN_MISSING', 'Set the GSTIN of both warehouses first', {
        missing: [src, dst].filter((w) => (w?.gstin ?? null) === null).map((w) => w?.code ?? null),
      });
    const k = kind.kind;
    const lines = (await this.lines(t)).map((l) => ({
      ...l,
      taxPaise: lineTax(l.valuePaise, l.gstRate, k),
    }));
    const id = await this.deps.runInTransaction(async (tx) => {
      const locked = await this.deps.restockRepository.lockTransfer(tx, transferId);
      if (locked === null) throw new NotFoundError('Transfer');
      if (locked.status !== 'READY' || locked.departedAt !== null)
        throw conflict(
          'INVALID_STATE',
          'Documents are issued after scan-out, before the truck leaves',
        );
      if (locked.version !== t.version)
        throw conflict('VERSION_CONFLICT', 'The transfer changed meanwhile; reload');
      await this.deps.fulfilmentExceptions.assertNoComplianceFlag('TRANSFER', transferId, tx);
      if ((await this.repo.docs(transferId, tx)).some((d) => d.status === 'ISSUED'))
        throw conflict('DOC_EXISTS', 'Cancel the issued document first');
      const valuePaise = lines.reduce((s, l) => s + l.valuePaise, 0);
      const taxPaise = lines.reduce((s, l) => s + l.taxPaise, 0);
      const docNo = await this.deps.stockService.nextDocNo(tx, kind.kind);
      const d = await this.repo.createDoc(tx, {
        id: uuidv7(),
        transferId,
        kind: kind.kind,
        docNo,
        sourceGstin: sg,
        destGstin: dg,
        treatment: kind.treatment,
        valuePaise: BigInt(valuePaise),
        taxPaise: BigInt(taxPaise),
        lines: lines,
        ewayRequired: ewayRequired(
          valuePaise + taxPaise,
          this.deps.config.EWAY_BILL_THRESHOLD_PAISE,
        ),
        issuedBy: caller.userId,
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'transfer.document_issued',
        targetType: 'transfer',
        targetId: transferId,
        after: { docId: d.id, docNo, kind: kind.kind, valuePaise, taxPaise },
      });
      return d.id;
    });
    return this.view(await this.mustDoc(transferId, id));
  }

  async cancel(caller: Caller, transferId: string, docId: string, reason: string) {
    const t = await this.deps.restockRepository.transfer(transferId);
    if (t === null) throw new NotFoundError('Transfer');
    caller.access.require('inventory.transfer', t.sourceWarehouseId);
    await this.deps.runInTransaction(async (tx) => {
      const locked = await this.deps.restockRepository.lockTransfer(tx, transferId);
      // Goods sent without a FarmX trip never get a departure time: received = they left.
      if (locked?.status !== 'READY' || locked.departedAt !== null)
        throw conflict('INVALID_STATE', 'The goods have left; the document stays');
      const d = await this.repo.doc(docId, tx);
      if (d?.transferId !== transferId) throw new NotFoundError('Document');
      if (!(await this.repo.cancelDoc(tx, docId, caller.userId, reason)))
        throw conflict('INVALID_STATE', 'The document is already cancelled');
      await this.deps.ewayBills.cancelForSubjectInTx(tx, caller.userId, 'TRANSFER', docId, reason);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'transfer.document_cancelled',
        targetType: 'transfer',
        targetId: transferId,
        after: { docId, docNo: d.docNo },
        reason,
      });
    });
    return this.view(await this.mustDoc(transferId, docId));
  }

  /** The e-way bill number, once (a wrong number = cancel the document and re-issue). */
  async setEway(caller: Caller, transferId: string, docId: string, ewayNo: string) {
    if (!isEwayNo(ewayNo))
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        'An e-way bill number has 12 or 14 digits',
        422,
        { details: { reason: 'EWAY_FORMAT' } },
      );
    const t = await this.deps.restockRepository.transfer(transferId);
    if (t === null) throw new NotFoundError('Transfer');
    caller.access.require('inventory.transfer', t.sourceWarehouseId);
    await this.deps.runInTransaction(async (tx) => {
      const d = await this.repo.doc(docId, tx);
      if (d?.transferId !== transferId) throw new NotFoundError('Document');
      if (!(await this.repo.setEway(tx, docId, ewayNo)))
        throw conflict(
          'EWAY_SET',
          'The e-way bill number is already entered (or the document is cancelled)',
        );
      await this.deps.ewayBills.recordInTx(tx, caller.userId, {
        subjectType: 'TRANSFER',
        subjectId: docId,
        subjectNo: d.docNo,
        warehouseId: t.sourceWarehouseId,
        ewbNo: ewayNo,
        valuePaise: d.valuePaise + d.taxPaise,
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'transfer.eway_recorded',
        targetType: 'transfer',
        targetId: transferId,
        after: { docId, ewayNo },
      });
    });
    return this.view(await this.mustDoc(transferId, docId));
  }

  async pdf(caller: Caller, transferId: string, docId: string) {
    const t = await this.visible(caller, transferId);
    const d = await this.mustDoc(transferId, docId);
    const whs = new Map(
      (await this.deps.warehousesService.findMany([t.sourceWarehouseId, t.destWarehouseId])).map(
        (w) => [w.id, w],
      ),
    );
    const lines = d.lines as unknown as DocLine[];
    const sti = d.kind === 'STI';
    return {
      fileName: `${d.docNo}.pdf`,
      body: await renderDocPdf({
        kicker: sti ? 'Stock transfer invoice' : 'Delivery challan',
        title: d.docNo,
        subtitle: `Transfer ${t.trNo}${d.status === 'CANCELLED' ? ' · CANCELLED' : ''}`,
        facts: [
          ['From', `${whs.get(t.sourceWarehouseId)?.name ?? '—'} · GSTIN ${d.sourceGstin}`],
          ['To', `${whs.get(t.destWarehouseId)?.name ?? '—'} · GSTIN ${d.destGstin}`],
          [
            'Treatment',
            sti
              ? 'Supply between distinct persons (different GSTIN)'
              : 'Movement within one GSTIN (not a supply)',
          ],
          ['E-way bill', d.ewayNo ?? (d.ewayRequired ? 'Required — not entered' : 'Not required')],
          ['Issued', d.issuedAt.toISOString().slice(0, 10)],
        ],
        columns: [
          { label: 'SKU', width: 70 },
          { label: 'Item', width: 150 },
          { label: 'HSN', width: 50 },
          { label: 'Batch', width: 70 },
          { label: 'Qty', width: 40, align: 'right' },
          { label: 'Value ₹', width: 70, align: 'right' },
          { label: 'GST ₹', width: 60, align: 'right' },
        ],
        rows: lines.map((l) => [
          l.sku,
          l.name,
          l.hsnCode,
          l.batchNo,
          l.qty,
          rupees(l.valuePaise),
          sti ? rupees(l.taxPaise) : '—',
        ]),
        totals: [
          ['Value', `₹${rupees(Number(d.valuePaise))}`],
          ...(sti ? ([['GST', `₹${rupees(Number(d.taxPaise))}`]] as [string, string][]) : []),
        ],
        footer: sti
          ? 'Value basis (Rule 28) pending CA sign-off.'
          : 'Goods sent for own use between branches; not a sale.',
        at: d.issuedAt,
      }),
    };
  }

  // ── helpers ──

  private async lines(
    t: NonNullable<Awaited<ReturnType<Cradle['restockRepository']['transfer']>>>,
  ): Promise<DocLine[]> {
    const live = t.lines.filter((l) => l.qty > 0);
    const ids = [...new Set(live.map((l) => l.variantId))];
    const [variants, costs, batches] = await Promise.all([
      this.deps.stockService.variantRows(ids),
      this.deps.valuationService.unitCostMap([t.sourceWarehouseId, t.destWarehouseId], ids),
      this.deps.stockService.batchNos(live.map((l) => l.batchId)),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const missing: string[] = [];
    const out = live.map((l): DocLine => {
      const p = v.get(l.variantId);
      const po =
        costs.get(`${t.sourceWarehouseId}:${l.variantId}`) ??
        costs.get(`${t.destWarehouseId}:${l.variantId}`);
      const unit = po ?? p?.mrp?.toString() ?? null;
      if (unit === null) missing.push(p?.sku ?? l.variantId);
      const unitPaise = Math.round(Number(unit ?? 0) * 100);
      const valuePaise = unitPaise * l.qty;
      const gstRate =
        p?.gstRate === null || p?.gstRate === undefined ? null : Number(p.gstRate.toString());
      return {
        lineNo: l.lineNo,
        variantId: l.variantId,
        sku: p?.sku ?? null,
        name: p?.name ?? null,
        hsnCode: p?.hsnCode ?? null,
        batchNo: batches.get(l.batchId) ?? null,
        qty: l.qty,
        unitPaise,
        costBasis: po === undefined ? 'MRP' : 'PO',
        valuePaise,
        gstRate,
        taxPaise: 0,
      };
    });
    if (missing.length > 0)
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        `No purchase price or MRP for ${missing.join(', ')}`,
        422,
        {
          details: { reason: 'COST_MISSING', skus: missing },
        },
      );
    return out;
  }

  private async visible(caller: Caller, transferId: string) {
    const t = await this.deps.restockRepository.transfer(transferId);
    if (t === null) throw new NotFoundError('Transfer');
    if (!caller.access.can('inventory.view', t.sourceWarehouseId))
      caller.access.require('inventory.view', t.destWarehouseId);
    return t;
  }

  private async mustDoc(transferId: string, docId: string): Promise<DocRow> {
    const d = await this.repo.doc(docId);
    if (d?.transferId !== transferId) throw new NotFoundError('Document');
    return d;
  }

  private view(d: DocRow) {
    return {
      id: d.id,
      transferId: d.transferId,
      kind: d.kind,
      kindLabel: d.kind === 'STI' ? 'Stock transfer invoice' : 'Delivery challan',
      docNo: d.docNo,
      sourceGstin: d.sourceGstin,
      destGstin: d.destGstin,
      treatment: d.treatment,
      valuePaise: Number(d.valuePaise),
      taxPaise: Number(d.taxPaise),
      lines: d.lines,
      ewayRequired: d.ewayRequired,
      ewayNo: d.ewayNo,
      status: d.status,
      issuedBy: d.issuedBy,
      issuedAt: d.issuedAt,
      cancelReason: d.cancelReason,
      cancelledAt: d.cancelledAt,
      pdfPath: `stock/transfers/${d.transferId}/documents/${d.id}/pdf`,
    };
  }
}
