import { ValidationError } from '@farmx/common/errors';
import { INWARD_EWAY_NO, INWARD_EWAY_NO_TEXT } from '@farmx/common/gst';
import type { Tx } from '@farmx/database';
import type {
  EventEnvelope,
  WarehouseGrnPostedV1,
  WarehouseVendorDamageChangedV1,
  WarehouseVendorDocumentsCheckedV1,
  WarehouseVendorPoChangedV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istDay, toDateColumn } from '../../adapters/clock.js';
import { type EventHandlerMap, emitVendorEvent } from '../../adapters/events.js';
import { UpstreamRefusal } from '../../adapters/internal-http.js';
import type { VendorCaller } from '../../middleware/guards.js';
import { type ActorRef, conflict, found } from '../../shared/helpers.js';

import type { DispatchRow, DocumentRow } from './procurement.repository.js';
import {
  DOC_LABEL,
  DOC_TYPES,
  type DocType,
  MATCH_TOLERANCE_PCT,
  type MatchState,
  OPEN_FOR_DISPATCH,
  grossPaise,
  matchAmounts,
  matchLine,
  nextBlocker,
  overall,
  requiredDocs,
  rupees,
  toPaise,
  vendorPoStatus,
} from './procurement.rules.js';

/** warehouse `/internal/wms/vendor-pos` row (money = rupee strings). */
interface WhPoRow {
  id: string;
  requestNo: string;
  poNo: string | null;
  status: string;
  warehouse: { id: string; name: string; code: string } | null;
  requiredBy: string | null;
  createdAt: string;
  decidedAt: string | null;
  decisionNote: string | null;
  closeReason: string | null;
  subtotal: string | null;
  taxTotal: string | null;
  total: string | null;
  lineCount: number;
  orderedUnits: number;
  receivedUnits: number;
  acceptedUnits: number;
}
interface WhPoLine {
  variantId: string;
  sku: string | null;
  name: string | null;
  packLabel: string | null;
  temperatureClass: string | null;
  requestedQty: number;
  approvedQty: number | null;
  receivedQty: number;
  acceptedQty: number;
  unitPrice: string | null;
  gstRate: number | null;
  lineTotal: string | null;
}
interface WhPo extends WhPoRow {
  approver: string | null;
  lines: WhPoLine[];
}
interface DispatchLine {
  variantId: string;
  qty: number;
  ratePaise: number;
  gstRate: number | null;
  saleOrReturn: boolean | null;
}
interface MatchIn {
  variantId: string;
  item: string;
  poQty: number;
  poRate: string | null;
  grnQty: number | null;
}

const PERMISSION = 'vendor_portal.procurement';
const SYSTEM: ActorRef = { userId: null, ip: null, requestId: null };
const vendorActor = (vc: VendorCaller): ActorRef => ({
  userId: vc.userId,
  ip: vc.ip,
  requestId: vc.requestId,
});
const qtyOf = (l: WhPoLine) => l.approvedQty ?? l.requestedQty;
const linesOf = (d: DispatchRow) => d.lines as unknown as DispatchLine[];
const live = (ds: readonly DispatchRow[]) => ds.filter((d) => d.status !== 'FAILED');
const sentQty = (ds: readonly DispatchRow[]) => {
  const m = new Map<string, number>();
  for (const d of live(ds))
    for (const l of linesOf(d)) m.set(l.variantId, (m.get(l.variantId) ?? 0) + l.qty);
  return m;
};
const docView = (d: DocumentRow) => ({
  documentId: d.id,
  type: d.type,
  label: DOC_LABEL[d.type as DocType],
  status: d.status,
  docNo: d.docNo,
  amount: d.amountPaise === null ? null : rupees(Number(d.amountPaise)),
  validUntil: d.validUntil === null ? null : fromDateColumn(d.validUntil),
  fileName: d.fileName,
  uploadedAt: d.uploadedAt,
  reason: d.reason,
});
const dispatchView = (d: DispatchRow) => ({
  dispatchId: d.id,
  dispatchNo: d.dispatchNo,
  status: d.status,
  vehicleNo: d.vehicleRegNo,
  driverName: d.driverName,
  driverMobile: d.driverMobile,
  loggerId: d.loggerId,
  etaAt: d.etaAt,
  units: d.units,
  value: rupees(Number(d.valuePaise)),
  createdAt: d.createdAt,
  sentAt: d.sentAt,
  problem: d.status === 'FAILED' ? d.lastError : null,
});

/**
 * D-79 P6 vendor POs (#63–68). The PO is the warehouse PROCUREMENT request (read through
 * `/internal/wms/vendor-pos`, always with the caller's vendorId); this service keeps the vendor's
 * papers for the next dispatch and the dispatches. A dispatch becomes a warehouse ASN carrying the
 * papers: PENDING until the warehouse takes it (the sweeper retries; the intake is idempotent on
 * the dispatch number), FAILED (papers released) when the warehouse refuses it.
 */
export class PurchaseOrdersService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'procurementRepository'
      | 'quotationsService'
      | 'upstreams'
      | 'runInTransaction'
      | 'auditService'
      | 'mediaFiles'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.procurementRepository;
  }

  private async po(vendorId: string, id: string): Promise<WhPo> {
    try {
      return await this.deps.upstreams.call<WhPo>(
        'warehouse',
        'GET',
        `/internal/wms/vendor-pos/${id}?vendorId=${vendorId}`,
      );
    } catch (err) {
      if (err instanceof UpstreamRefusal) throw err.toAppError();
      throw err;
    }
  }

  // ── reads (#63, #64, #66, #68) ──

  async list(vendorId: string, q: { cursor?: string; limit: number }) {
    let page: { items: WhPoRow[]; nextCursor: string | null };
    try {
      page = await this.deps.upstreams.page<WhPoRow>(
        'warehouse',
        `/internal/wms/vendor-pos?vendorId=${vendorId}&limit=${String(q.limit)}${q.cursor === undefined ? '' : `&cursor=${q.cursor}`}`,
      );
    } catch (err) {
      if (err instanceof UpstreamRefusal) throw err.toAppError();
      throw err;
    }
    const ids = page.items.map((p) => p.id);
    const [totals, pending, sor] = await Promise.all([
      this.repo.dispatchTotals(ids),
      this.repo.pendingDocuments(ids),
      this.repo.sorByPo(ids),
    ]);
    return {
      items: page.items.map((p) => {
        const t = totals.get(p.id) ?? { dispatches: 0, units: 0, failed: 0 };
        const status = vendorPoStatus(p.status, t.dispatches);
        const remainingUnits = Math.max(p.orderedUnits - t.units, 0);
        const valueLeft =
          p.total === null || p.orderedUnits === 0
            ? 0
            : Math.round((toPaise(p.total) * remainingUnits) / p.orderedUnits);
        const required = requiredDocs({
          saleOrReturn: [...(sor.get(p.id)?.values() ?? [])].some(Boolean),
          valuePaise: valueLeft,
        });
        const ready = pending
          .filter((d) => d.poId === p.id && d.status !== 'REJECTED')
          .map((d) => d.type);
        const missing = required.filter((r) => !ready.includes(r));
        const grn = p.receivedUnits > 0 || p.acceptedUnits > 0 ? p.acceptedUnits : null;
        return {
          poId: p.id,
          number: p.poNo ?? p.requestNo,
          requestNo: p.requestNo,
          node: p.warehouse?.name ?? null,
          status,
          approvalsDone: p.poNo === null ? 0 : 1,
          approvalsNeeded: 1,
          docsReady: required.length - missing.length,
          docsNeeded: required.length,
          nextBlocker: nextBlocker({
            status,
            missingDocs: missing,
            remainingUnits,
            failedDispatch: t.failed > 0 && remainingUnits > 0,
          }),
          match: matchLine({
            poQty: p.orderedUnits,
            grnQty: grn,
            invoiceQty: t.units === 0 ? null : t.units,
            ratePaise: null,
          }).state,
          value: p.total ?? p.subtotal,
          orderedUnits: p.orderedUnits,
          dispatchedUnits: t.units,
          acceptedUnits: p.acceptedUnits,
          requiredBy: p.requiredBy,
          createdAt: p.createdAt,
        };
      }),
      nextCursor: page.nextCursor,
      limit: q.limit,
    };
  }

  async get(vendorId: string, id: string) {
    const p = await this.po(vendorId, id);
    const [dispatches, sor, docs] = await Promise.all([
      this.repo.dispatches(id),
      this.repo.sorByPo([id]),
      this.repo.documents(id),
    ]);
    const sent = sentQty(dispatches);
    const sorOf = sor.get(id) ?? new Map<string, boolean>();
    const cold = p.lines.map((l) => l.temperatureClass ?? '').filter((c) => c.startsWith('CC_'));
    const lines = p.lines.map((l) => ({
      lineId: l.variantId,
      variantId: l.variantId,
      sku: l.sku,
      item: l.name ?? l.variantId,
      pack: l.packLabel,
      batchExpectation: 'Batch number and expiry on every pack',
      qty: qtyOf(l),
      dispatchedQty: sent.get(l.variantId) ?? 0,
      remainingQty: Math.max(qtyOf(l) - (sent.get(l.variantId) ?? 0), 0),
      receivedQty: l.receivedQty,
      acceptedQty: l.acceptedQty,
      rate: l.unitPrice,
      taxPct: l.gstRate,
      amount:
        l.lineTotal ?? (l.unitPrice === null ? null : rupees(qtyOf(l) * toPaise(l.unitPrice))),
      saleOrReturn: sorOf.get(l.variantId) ?? false,
      coldChain: (l.temperatureClass ?? '').startsWith('CC_'),
    }));
    const t = live(dispatches);
    const status = vendorPoStatus(p.status, t.length);
    const remainingUnits = lines.reduce((n, l) => n + l.remainingQty, 0);
    const check = this.checklist(p, lines, docs);
    return {
      poId: p.id,
      number: p.poNo ?? p.requestNo,
      requestNo: p.requestNo,
      node: p.warehouse?.name ?? null,
      status,
      approvalsDone: p.poNo === null ? 0 : 1,
      approvalsNeeded: 1,
      docsReady: check.items.filter(
        (d) => d.required && d.status !== 'MISSING' && d.status !== 'REJECTED',
      ).length,
      docsNeeded: check.items.filter((d) => d.required).length,
      nextBlocker: nextBlocker({
        status,
        missingDocs: check.missing,
        remainingUnits,
        failedDispatch: dispatches.some((d) => d.status === 'FAILED') && remainingUnits > 0,
      }),
      match: (await this.match(vendorId, id, p, dispatches, docs)).state,
      value: p.total ?? p.subtotal,
      createdAt: p.createdAt,
      deliveryFrom: p.decidedAt,
      deliveryTo: p.requiredBy,
      coldChain:
        cold.length === 0
          ? null
          : cold.includes('CC_FRZ')
            ? 'Frozen: temperature logger required'
            : '2–8 °C: temperature logger required',
      approver: p.approver,
      note: p.decisionNote ?? p.closeReason,
      lines,
      dispatches: dispatches.map(dispatchView),
    };
  }

  /** Papers the next dispatch of the remaining quantity needs, and those already in. */
  private checklist(
    p: WhPo,
    lines: readonly { variantId: string; remainingQty: number; saleOrReturn: boolean }[],
    docs: readonly DocumentRow[],
  ) {
    const left = lines.filter((l) => l.remainingQty > 0);
    const value = left.reduce((s, l) => {
      const pl = p.lines.find((x) => x.variantId === l.variantId);
      return (
        s +
        (pl?.unitPrice === null || pl?.unitPrice === undefined
          ? 0
          : grossPaise(l.remainingQty, toPaise(pl.unitPrice), pl.gstRate))
      );
    }, 0);
    const required = requiredDocs({
      saleOrReturn: left.some((l) => l.saleOrReturn),
      valuePaise: value,
    });
    const pending = docs.filter((d) => d.dispatchId === null);
    const items = DOC_TYPES.filter(
      (t) => required.includes(t) || pending.some((d) => d.type === t) || t === 'EWAY_BILL',
    ).map((t) => {
      const d = pending.find((x) => x.type === t);
      return {
        ...(d === undefined
          ? {
              documentId: null,
              type: t,
              label: DOC_LABEL[t],
              status: 'MISSING',
              docNo: null,
              amount: null,
              validUntil: null,
              fileName: null,
              uploadedAt: null,
              reason: null,
            }
          : docView(d)),
        required: required.includes(t),
      };
    });
    const missing = required.filter(
      (t) => !pending.some((d) => d.type === t && d.status !== 'REJECTED'),
    );
    return { items, missing };
  }

  async documents(vendorId: string, id: string) {
    const p = await this.po(vendorId, id);
    const [dispatches, sor, docs] = await Promise.all([
      this.repo.dispatches(id),
      this.repo.sorByPo([id]),
      this.repo.documents(id),
    ]);
    const sent = sentQty(dispatches);
    const sorOf = sor.get(id) ?? new Map<string, boolean>();
    const lines = p.lines.map((l) => ({
      variantId: l.variantId,
      remainingQty: Math.max(qtyOf(l) - (sent.get(l.variantId) ?? 0), 0),
      saleOrReturn: sorOf.get(l.variantId) ?? false,
    }));
    const check = this.checklist(p, lines, docs);
    return {
      items: check.items,
      complete: check.missing.length === 0,
      missing: check.missing,
      hint: 'Proforma and challan always; the goods-on-approval note for sale-or-return lines; the e-way bill when a dispatch is over ₹50,000.',
      dispatches: dispatches.map((d) => ({
        dispatchId: d.id,
        dispatchNo: d.dispatchNo,
        status: d.status,
        items: docs.filter((x) => x.dispatchId === d.id).map(docView),
      })),
    };
  }

  // ── writes (#65, #67) ──

  /** #65 A paper for the next dispatch (replaces the same type while still pending). */
  async uploadDocument(
    vc: VendorCaller,
    id: string,
    body: {
      type: DocType;
      receipt: string;
      docNo?: string | null;
      amount?: number | null;
      validUntil?: string | null;
    },
  ) {
    const p = await this.po(vc.vendorId, id);
    if (!OPEN_FOR_DISPATCH.includes(p.status))
      throw conflict('PO_NOT_OPEN', 'Papers are uploaded once the PO is approved and still open');
    const docNo =
      body.type === 'EWAY_BILL' ? (body.docNo ?? '').replace(/\s+/g, '') : body.docNo?.trim();
    const problems: { path: string; message: string }[] = [];
    if (body.type === 'PROFORMA' && (body.amount ?? null) === null)
      problems.push({ path: 'amount', message: 'is required for a proforma (total incl. GST)' });
    if ((body.type === 'PROFORMA' || body.type === 'EWAY_BILL') && (docNo ?? '') === '')
      problems.push({ path: 'docNo', message: 'is required' });
    else if (body.type === 'EWAY_BILL' && !INWARD_EWAY_NO.test(docNo ?? ''))
      problems.push({ path: 'docNo', message: INWARD_EWAY_NO_TEXT });
    if (
      body.type === 'EWAY_BILL' &&
      ((body.validUntil ?? null) === null || (body.validUntil ?? '') < istDay())
    )
      problems.push({ path: 'validUntil', message: 'is required and must not have passed' });
    if (
      body.type === 'GOODS_ON_APPROVAL' &&
      ![...((await this.repo.sorByPo([id])).get(id)?.values() ?? [])].some(Boolean)
    )
      problems.push({
        path: 'type',
        message: 'the goods-on-approval note is for sale-or-return lines only',
      });
    if (problems.length > 0) throw new ValidationError(problems);
    const file = this.deps.mediaFiles.verify(body.receipt, vc.userId, 'receipt', 'vendor_document');
    await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockPo(tx, id);
      const data = {
        status: 'UPLOADED',
        reason: null,
        docNo: docNo ?? null,
        amountPaise:
          body.amount === undefined || body.amount === null ? null : BigInt(toPaise(body.amount)),
        validUntil:
          body.validUntil === undefined || body.validUntil === null
            ? null
            : toDateColumn(body.validUntil),
        fileKey: file.key,
        fileName: (file.fileName ?? `${body.type.toLowerCase()}.pdf`).slice(0, 160),
        mime: file.mime,
        size: file.size,
        sha256: file.sha256,
        uploadedBy: vc.userId,
        uploadedAt: new Date(),
      };
      const cur = await this.repo.pendingDocument(tx, id, body.type);
      const doc =
        cur === null
          ? await this.repo.createDocument(tx, {
              ...data,
              vendorId: vc.vendorId,
              poId: id,
              pendingKey: `${id}:${body.type}`,
              type: body.type,
            })
          : await this.repo.updateDocument(tx, cur.id, data);
      await this.deps.auditService.record(tx, vendorActor(vc), {
        action: 'procurement.po_document_uploaded',
        targetType: 'po',
        targetId: id,
        after: { documentId: doc.id, type: body.type, replaced: cur !== null },
      });
    });
    return this.documents(vc.vendorId, id);
  }

  /** The file of a PO paper (the vendor's own; staff any). */
  async documentFile(vendorId: string | null, poId: string, docId: string) {
    const d = await this.repo.document(docId);
    if (d?.poId !== poId || (vendorId !== null && d.vendorId !== vendorId))
      return found<DocumentRow>(null, 'Document') as never;
    const f = await this.deps.mediaFiles.read(d.fileKey);
    return { ...f, fileName: d.fileName };
  }

  /**
   * #67 Dispatch (all remaining quantity, or `lines`): locked until the papers for this load are in
   * (409 DOCUMENTS_INCOMPLETE), licence must cover the SKUs (409 LICENCE_NOT_COVERED), a cold-chain
   * SKU needs the temperature logger. One PO at a time (advisory lock), so two dispatches cannot
   * take the same remaining quantity.
   */
  async dispatch(
    vc: VendorCaller,
    id: string,
    body: {
      vehicleNo: string;
      driverName: string;
      driverMobile: string;
      loggerId?: string | null;
      etaAt?: string;
      lines?: { variantId: string; qty: number }[];
    },
  ) {
    const p = await this.po(vc.vendorId, id);
    if (!OPEN_FOR_DISPATCH.includes(p.status))
      throw conflict('PO_NOT_OPEN', 'This PO is not open for dispatch', { status: p.status });
    const [sor, facts] = await Promise.all([
      this.repo.sorByPo([id]),
      this.deps.quotationsService.facts(p.lines.map((l) => l.variantId)),
    ]);
    const sorOf = sor.get(id);
    const created = await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockPo(tx, id);
      const dispatches = await this.repo.dispatches(id, tx);
      const sent = sentQty(dispatches);
      const remaining = (variantId: string) => {
        const l = p.lines.find((x) => x.variantId === variantId);
        return l === undefined ? 0 : Math.max(qtyOf(l) - (sent.get(variantId) ?? 0), 0);
      };
      const want =
        body.lines ??
        p.lines
          .map((l) => ({ variantId: l.variantId, qty: remaining(l.variantId) }))
          .filter((l) => l.qty > 0);
      if (want.length === 0)
        throw conflict('NOTHING_TO_DISPATCH', 'Everything on this PO is already dispatched');
      const over = want.filter((l) => l.qty > remaining(l.variantId));
      if (over.length > 0)
        throw conflict('OVER_PO_QTY', 'More than the PO still has open', {
          lines: over.map((l) => ({ variantId: l.variantId, remaining: remaining(l.variantId) })),
        });
      const lines: DispatchLine[] = want.map((w) => {
        const l = p.lines.find((x) => x.variantId === w.variantId);
        if (l?.unitPrice === null || l?.unitPrice === undefined)
          throw conflict('PO_NOT_PRICED', 'A PO line has no rate; ask FarmX to correct the PO');
        return {
          variantId: w.variantId,
          qty: w.qty,
          ratePaise: toPaise(l.unitPrice),
          gstRate: l.gstRate,
          saleOrReturn: sorOf === undefined ? null : (sorOf.get(w.variantId) ?? false),
        };
      });
      const cold = lines.some((l) =>
        (p.lines.find((x) => x.variantId === l.variantId)?.temperatureClass ?? '').startsWith(
          'CC_',
        ),
      );
      if (cold && (body.loggerId ?? '').trim() === '')
        throw new ValidationError([
          { path: 'loggerId', message: 'a cold-chain load needs the temperature logger id' },
        ]);
      await this.deps.quotationsService.assertCovered(
        vc.vendorId,
        lines.map((l) => l.variantId),
        facts,
      );
      const valuePaise = lines.reduce((s, l) => s + grossPaise(l.qty, l.ratePaise, l.gstRate), 0);
      const required = requiredDocs({
        saleOrReturn: lines.some((l) => l.saleOrReturn === true),
        valuePaise,
      });
      const pending = (await this.repo.documents(id, tx)).filter((d) => d.dispatchId === null);
      const missing = required.filter(
        (t) => !pending.some((d) => d.type === t && d.status !== 'REJECTED'),
      );
      if (missing.length > 0)
        throw conflict(
          'DOCUMENTS_INCOMPLETE',
          `Upload first: ${missing.map((t) => DOC_LABEL[t]).join(', ')}`,
          { missing },
        );
      const eway = pending.find((d) => d.type === 'EWAY_BILL');
      if (eway?.validUntil && fromDateColumn(eway.validUntil) < istDay())
        throw conflict('EWAY_BILL_EXPIRED', 'The e-way bill has expired; upload the new one');
      const d = await this.repo.createDispatch(tx, {
        dispatchNo: await this.repo.nextNo(tx, 'VDS'),
        vendorId: vc.vendorId,
        poId: id,
        poNo: p.poNo,
        warehouseId: p.warehouse?.id ?? '',
        vehicleRegNo: body.vehicleNo.trim().toUpperCase(),
        driverName: body.driverName.trim(),
        driverMobile: body.driverMobile.trim(),
        loggerId: body.loggerId?.trim() ?? null,
        etaAt:
          body.etaAt === undefined ? new Date(Date.now() + 24 * 3_600_000) : new Date(body.etaAt),
        lines: lines as unknown as object,
        units: lines.reduce((n, l) => n + l.qty, 0),
        valuePaise: BigInt(valuePaise),
        createdBy: vc.userId,
      });
      await this.repo.attachDocuments(tx, id, d.id);
      await this.deps.auditService.record(tx, vendorActor(vc), {
        action: 'procurement.dispatched',
        targetType: 'po',
        targetId: id,
        after: { dispatchId: d.id, dispatchNo: d.dispatchNo, units: d.units },
      });
      return d;
    });
    return dispatchView(await this.send(created.id));
  }

  /** Hands a PENDING dispatch to the warehouse as an ASN with its papers. */
  async send(dispatchId: string): Promise<DispatchRow> {
    const d = found(await this.repo.dispatch(dispatchId), 'Dispatch');
    if (d.status !== 'PENDING') return d;
    const docs = (await this.repo.documents(d.poId)).filter((x) => x.dispatchId === d.id);
    try {
      const asn = await this.deps.upstreams.call<{ id: string }>(
        'warehouse',
        'POST',
        '/internal/wms/gate/asns',
        {
          warehouseId: d.warehouseId,
          vendorId: d.vendorId,
          vendorAsnRef: d.dispatchNo,
          restockRequestId: d.poId,
          vehicleRegNo: d.vehicleRegNo,
          etaAt: d.etaAt.toISOString(),
          driverName: d.driverName,
          driverMobile: d.driverMobile,
          notes: d.loggerId === null ? null : `Temperature logger ${d.loggerId}`,
          lines: linesOf(d).map((l) => ({
            variantId: l.variantId,
            qty: l.qty,
            ownerType: l.saleOrReturn === null ? null : l.saleOrReturn ? 'SOR' : 'FARMX',
          })),
          documents: docs.map((x) => ({
            type: x.type,
            docNo: x.docNo,
            validUntil: x.validUntil === null ? null : fromDateColumn(x.validUntil),
            fileKey: x.fileKey,
            fileName: x.fileName,
            size: x.size,
            mime: x.mime,
          })),
        },
      );
      return await this.deps.runInTransaction((tx) =>
        this.repo.updateDispatch(tx, d.id, {
          status: 'SENT',
          asnId: asn.id,
          sentAt: new Date(),
          attempts: { increment: 1 },
          lastError: null,
        }),
      );
    } catch (err) {
      if (!(err instanceof UpstreamRefusal)) {
        this.deps.logger.warn(
          { err, dispatchId },
          'warehouse did not take the dispatch yet; the sweeper retries',
        );
        return this.deps.runInTransaction((tx) =>
          this.repo.updateDispatch(tx, d.id, {
            attempts: { increment: 1 },
            lastError: 'Warehouse not reachable; retrying',
          }),
        );
      }
      return this.deps.runInTransaction(async (tx) => {
        const failed = await this.repo.updateDispatch(tx, d.id, {
          status: 'FAILED',
          attempts: { increment: 1 },
          lastError: err.message.slice(0, 300),
        });
        await this.repo.releaseDocuments(tx, d.poId, d.id);
        await this.deps.auditService.record(tx, SYSTEM, {
          action: 'procurement.dispatch_refused',
          targetType: 'po',
          targetId: d.poId,
          after: { dispatchId: d.id, error: err.message.slice(0, 300) },
        });
        return failed;
      });
    }
  }

  /** Sweeper: dispatches the warehouse could not take yet. */
  async retryDispatches(): Promise<void> {
    for (const d of await this.repo.pendingDispatches()) await this.send(d.id);
  }

  // ── three-way match (#68, warehouse #223) ──

  private compute(
    lines: readonly MatchIn[],
    dispatches: readonly DispatchRow[],
    docs: readonly DocumentRow[],
  ) {
    const ds = live(dispatches);
    const inv = sentQty(ds);
    const out = lines.map((l) => {
      const invoiceQty = ds.length === 0 ? null : (inv.get(l.variantId) ?? 0);
      const m = matchLine({
        poQty: l.poQty,
        grnQty: l.grnQty,
        invoiceQty,
        ratePaise: l.poRate === null ? null : toPaise(l.poRate),
      });
      return {
        lineId: l.variantId,
        variantId: l.variantId,
        item: l.item,
        poQty: l.poQty,
        grnQty: l.grnQty,
        invoiceQty,
        poRate: l.poRate,
        // Rates come from the locked rate card, so the invoice rate is the PO rate; the proforma total is checked below.
        invoiceRate: invoiceQty === null ? null : l.poRate,
        tolerancePct: MATCH_TOLERANCE_PCT,
        variance: m.variancePaise === null ? null : rupees(m.variancePaise),
        state: m.state,
      };
    });
    const ids = new Set(ds.map((d) => d.id));
    const proformas = docs.filter(
      (d) =>
        d.type === 'PROFORMA' &&
        d.dispatchId !== null &&
        ids.has(d.dispatchId) &&
        d.amountPaise !== null,
    );
    const proforma =
      proformas.length === 0 ? null : proformas.reduce((s, d) => s + Number(d.amountPaise), 0);
    const expected = ds.length === 0 ? null : ds.reduce((s, d) => s + Number(d.valuePaise), 0);
    const a = matchAmounts(proforma, expected);
    const states: MatchState[] = [...out.map((l) => l.state), a.state];
    return {
      tolerancePct: MATCH_TOLERANCE_PCT,
      state: overall(states),
      amounts: {
        proforma: proforma === null ? null : rupees(proforma),
        expected: expected === null ? null : rupees(expected),
        variance: a.variancePaise === null ? null : rupees(a.variancePaise),
        state: a.state,
      },
      lines: out,
    };
  }

  private async match(
    vendorId: string,
    id: string,
    p?: WhPo,
    dispatches?: DispatchRow[],
    docs?: DocumentRow[],
  ) {
    const po = p ?? (await this.po(vendorId, id));
    const [ds, dc] = await Promise.all([
      dispatches ?? this.repo.dispatches(id),
      docs ?? this.repo.documents(id),
    ]);
    return this.compute(
      po.lines.map((l) => ({
        variantId: l.variantId,
        item: `${l.name ?? l.variantId}${l.packLabel === null ? '' : ` ${l.packLabel}`}`,
        poQty: qtyOf(l),
        poRate: l.unitPrice,
        grnQty: l.receivedQty > 0 || l.acceptedQty > 0 ? l.acceptedQty : null,
      })),
      ds,
      dc,
    );
  }

  /** #68 PO vs GRN vs proforma, per SKU and in total. */
  threeWayMatch(vendorId: string, id: string) {
    return this.match(vendorId, id);
  }

  /** Warehouse #223: the receipt's lines with the invoice side of its ASN (or of the whole PO). */
  async matchForReceipt(input: {
    vendorId: string;
    poId: string;
    asnId: string | null;
    lines: MatchIn[];
  }) {
    const one =
      input.asnId === null ? null : await this.repo.dispatchByAsn(input.vendorId, input.asnId);
    const ds =
      one === null
        ? (await this.repo.dispatches(input.poId)).filter((d) => d.vendorId === input.vendorId)
        : [one];
    return this.compute(input.lines, ds, await this.repo.documents(input.poId));
  }

  // ── warehouse events → vendor notices ──

  eventHandlers(): EventHandlerMap {
    return {
      'warehouse.vendor_documents_checked.v1': (e: EventEnvelope, tx: Tx) =>
        this.onDocumentsChecked(e.data as WarehouseVendorDocumentsCheckedV1, tx),
      'warehouse.vendor_po_changed.v1': (e: EventEnvelope, tx: Tx) =>
        this.onPoChanged(e.data as WarehouseVendorPoChangedV1, tx),
      'warehouse.grn_posted.v1': (e: EventEnvelope, tx: Tx) =>
        this.onGrnPosted(e.data as WarehouseGrnPostedV1, tx),
      'warehouse.vendor_damage_changed.v1': (e: EventEnvelope, tx: Tx) =>
        this.onDamageChanged(e.data as WarehouseVendorDamageChangedV1, tx),
    };
  }

  private async onDocumentsChecked(d: WarehouseVendorDocumentsCheckedV1, tx: Tx) {
    const disp = await this.repo.dispatchByAsn(d.vendorId, d.asnId, tx);
    if (disp === null) return;
    for (const r of d.results)
      await this.repo.setDocumentStatus(tx, disp.id, r.docType, r.status, r.note);
    const rejected = d.results.filter((r) => r.status === 'REJECTED');
    if (!d.notify && rejected.length === 0 && d.missing.length === 0) return;
    const label = (t: string) => (DOC_LABEL[t as DocType] as string | undefined) ?? t;
    const parts = [
      d.missing.length > 0 ? `Needed: ${d.missing.map(label).join(', ')}.` : '',
      rejected.length > 0
        ? `Not accepted: ${rejected.map((r) => `${label(r.docType)}${r.note === null ? '' : ` (${r.note})`}`).join(', ')}.`
        : '',
      d.note ?? '',
    ].filter((x) => x !== '');
    await this.notice(
      tx,
      d.vendorId,
      'po_documents',
      disp.poId,
      `docs:${d.asnId}:${d.at}`,
      `${disp.dispatchNo}: the warehouse gate needs papers`,
      parts.join(' '),
      1,
    );
  }

  private async onPoChanged(d: WarehouseVendorPoChangedV1, tx: Tx) {
    const no = d.poNo ?? d.requestNo;
    const title: Record<string, string> = {
      APPROVED: `PO ${no} approved: upload the papers and dispatch`,
      REJECTED: `PO ${no} was not approved`,
      SENT_BACK: `PO ${no} is being revised by FarmX`,
      CANCELLED: `PO ${no} cancelled`,
      CLOSED: `PO ${no} short-closed: nothing more to send`,
    };
    await this.notice(
      tx,
      d.vendorId,
      'po_changed',
      d.poId,
      `po:${d.poId}:${d.change}:${d.at}`,
      title[d.change] ?? `PO ${no}: ${d.status}`,
      d.note ?? '',
      d.change === 'APPROVED' ? 0 : 1,
    );
  }

  private async onGrnPosted(d: WarehouseGrnPostedV1, tx: Tx) {
    if (d.vendorId === null) return;
    for (const g of d.grns)
      await this.notice(
        tx,
        d.vendorId,
        'grn_posted',
        g.receiptId,
        `grn:${g.grnNo}`,
        `GRN ${g.grnNo} posted${g.poNo === null ? '' : ` for ${g.poNo}`}`,
        `${String(g.acceptedUnits)} units accepted at the warehouse.`,
        0,
      );
  }

  /** D-79 P7 damage incidents: RAISED asks for the vendor's return / destroy choice (Vendor Admins). */
  private onDamageChanged(d: WarehouseVendorDamageChangedV1, tx: Tx) {
    const title: Record<string, string> = {
      RAISED: `${d.incidentNo}: ${String(d.units)} damaged units, choose return or destruction`,
      EXECUTED: `${d.incidentNo}: disposition carried out`,
      CANCELLED: `${d.incidentNo}: damage incident cancelled`,
    };
    return this.notice(
      tx,
      d.vendorId,
      'damage_incident',
      d.incidentId,
      `dmg:${d.incidentId}:${d.change}`,
      title[d.change] ?? `${d.incidentNo}: ${d.status}`,
      d.note ?? '',
      d.change === 'RAISED' ? 1 : 0,
      {
        permission: 'vendor_portal.manage',
        link: '/damaged-goods',
      },
    );
  }

  private notice(
    tx: Tx,
    vendorId: string,
    kind: string,
    ref: string,
    key: string,
    title: string,
    body: string,
    high: number,
    o = { permission: PERMISSION, link: '/purchasing' },
  ) {
    return emitVendorEvent(
      tx,
      'vendor.notice.v1',
      {
        vendorId,
        kind,
        permission: o.permission,
        ref,
        key: key.slice(0, 200),
        vars: { title: title.slice(0, 200), body: body.slice(0, 500), link: o.link, high },
      },
      ref,
    );
  }
}
