import { isSuperAdmin } from '@farmx/common/auth';
import type { StatsRange } from '@farmx/common/stats';
import { type ApprovalSla, approvalSlaOf } from '@farmx/common/metrics';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { renderDocPdf } from '../../adapters/doc-pdf.js';
import type { Caller } from '../../middleware/guards.js';
import { decodeCursor, encodeCursor } from '../../middleware/paging.js';
import { istRange } from '../../middleware/range.js';
import type { ApprovalSubject } from '../approvals/index.js';
import type { DebitNoteRow, DisposalRow, VarianceRow } from './receiving.repository.js';
import * as R from './receiving.rules.js';

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const conflict = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...details } });
const keyset = (cursor: string | undefined): [string, string] | undefined => {
  const c = decodeCursor(cursor);
  return c === null ? undefined : [String(c[0]), String(c[1])];
};
const page = <T extends { createdAt: Date; id: string }>(rows: T[], limit: number) => {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeCursor([last.createdAt.toISOString(), last.id])
        : null,
    limit,
  };
};

export interface DnLineInput {
  kind: 'ITEM' | 'HANDLING';
  variantId?: string | null;
  description?: string | null;
  qty: number;
  rate?: number | null;
  gstRate?: number | null;
}

export interface DnInput {
  warehouseId: string;
  vendorId: string;
  receivingId?: string | null;
  restockRequestId?: string | null;
  reason?: string | null;
  lines: DnLineInput[];
}

/**
 * D-74 W6 claims: receiving variances (VAR-), debit notes (DN-), rejected-stock disposals (DSP-).
 * Approvals are admin only, tiered by the approval matrix (decision 4); the approver is never the
 * maker. A rejected approval goes back to the maker to edit and resubmit.
 */
export class ReceivingClaims {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'receivingRepository'
      | 'receivingService'
      | 'stockService'
      | 'stockInbound'
      | 'restockService'
      | 'approvalsService'
      | 'runInTransaction'
      | 'auditService'
    >,
  ) {}

  private get repo() {
    return this.deps.receivingRepository;
  }

  // ── variances ──

  /** D-76 #74: receiving variances waiting for approval (one working day). */
  varianceSla(caller: Caller, range: StatsRange, holidays?: string): Promise<ApprovalSla> {
    const scope = caller.access.scope('inventory.view');
    return approvalSlaOf(range, (gte, lt) => this.repo.varianceSlaRows(scope, gte, lt), holidays);
  }

  async variances(
    caller: Caller,
    q: {
      warehouseId?: string;
      status?: string;
      type?: string;
      vendorId?: string;
      from?: string;
      to?: string;
      cursor?: string;
      limit: number;
    },
  ) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const closed = q.status === 'RESOLVED' || q.status === 'CANCELLED';
    const after = keyset(q.cursor);
    const rows = await this.repo.variances(caller.access.scope('inventory.view'), {
      ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
      ...(q.status === undefined ? {} : { statuses: [q.status] }),
      ...(q.type === undefined ? {} : { type: q.type }),
      ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
      ...istRange(q.from, q.to, closed),
      ...(after === undefined ? {} : { after }),
      limit: q.limit,
    });
    const p = page(rows, q.limit);
    const v = new Map(
      (await this.deps.stockService.projection(p.items.map((x) => x.variantId))).map((x) => [
        x.variantId,
        x,
      ]),
    );
    return { ...p, items: p.items.map((x) => this.varianceView(x, v.get(x.variantId))) };
  }

  async variance(caller: Caller, id: string) {
    const x = await this.mustVariance(caller, id, 'inventory.view');
    const [v] = await this.deps.stockService.projection([x.variantId]);
    const r = await this.repo.get(x.receivingId);
    const tier = x.requiredPermission === null ? await this.tierOf('RECEIVING_VARIANCE', x) : null;
    return {
      ...this.varianceView(x, v),
      receiving: r === null ? null : { id: r.id, rcvNo: r.rcvNo, poNo: r.poNo, status: r.status },
      approval:
        x.requiredPermission === null
          ? tier
          : { tier: x.approvalTier, permission: x.requiredPermission },
    };
  }

  private varianceView(x: VarianceRow, v?: { sku: string; name: string }) {
    return {
      id: x.id,
      varNo: x.varNo,
      receivingId: x.receivingId,
      warehouseId: x.warehouseId,
      vendorId: x.vendorId,
      lineNo: x.lineNo,
      variantId: x.variantId,
      sku: v?.sku ?? null,
      name: v?.name ?? null,
      type: x.type,
      typeLabel: R.VARIANCE_LABEL[x.type],
      qty: x.qty,
      value: x.value.toFixed(2),
      status: x.status,
      reasonCode: x.reasonCode,
      note: x.note,
      mediaIds: x.mediaIds,
      approvalTier: x.approvalTier,
      requiredPermission: x.requiredPermission,
      rejectionNote: x.rejectionNote,
      vendorResponse: x.vendorResponse,
      resolution: x.resolution,
      debitNoteId: x.debitNoteId,
      submittedAt: x.submittedAt?.toISOString() ?? null,
      decidedAt: x.decidedAt?.toISOString() ?? null,
      resolvedAt: x.resolvedAt?.toISOString() ?? null,
      version: x.version,
      createdAt: x.createdAt.toISOString(),
    };
  }

  async patchVariance(
    caller: Caller,
    id: string,
    b: {
      expectedVersion: number;
      reasonCode?: string | null;
      note?: string | null;
      mediaIds?: string[];
    },
  ) {
    await this.onVariance(
      caller,
      id,
      'inventory.receive',
      ['OPEN'],
      b.expectedVersion,
      async (tx, x) => {
        await this.repo.updateVariance(tx, x.id, {
          ...(b.reasonCode === undefined ? {} : { reasonCode: b.reasonCode }),
          ...(b.note === undefined ? {} : { note: b.note }),
          ...(b.mediaIds === undefined ? {} : { mediaIds: b.mediaIds }),
        });
        return 'receiving_variance.updated';
      },
    );
    return this.variance(caller, id);
  }

  async submitVariance(caller: Caller, id: string) {
    await this.onVariance(caller, id, 'inventory.receive', ['OPEN'], null, async (tx, x) => {
      if ((x.reasonCode ?? '') === '')
        throw new ValidationError([
          { path: 'body.reasonCode', message: 'give a reason code before submitting' },
        ]);
      const t = await this.tierOf('RECEIVING_VARIANCE', x, tx);
      await this.repo.updateVariance(tx, x.id, {
        status: 'PENDING_APPROVAL',
        submittedAt: new Date(),
        submittedBy: caller.userId,
        approvalTier: t.tier,
        requiredPermission: t.permission,
        rejectionNote: null,
      });
      return 'receiving_variance.submitted';
    });
    return this.variance(caller, id);
  }

  async decideVariance(caller: Caller, id: string, approve: boolean, note: string | null) {
    await this.onVariance(
      caller,
      id,
      'inventory.view',
      ['PENDING_APPROVAL'],
      null,
      async (tx, x) => {
        const t = await this.tierOf('RECEIVING_VARIANCE', x, tx);
        this.checker(caller, [x.createdBy, x.submittedBy], t.permission, t.tier);
        if (!approve && (note ?? '').trim().length < 5)
          throw new ValidationError([{ path: 'body.note', message: 'say why (≥ 5 characters)' }]);
        await this.repo.updateVariance(
          tx,
          x.id,
          approve
            ? {
                status: 'APPROVED',
                decidedAt: new Date(),
                decidedBy: caller.userId,
                approvalTier: t.tier,
                requiredPermission: t.permission,
              }
            : {
                status: 'OPEN',
                decidedAt: new Date(),
                decidedBy: caller.userId,
                rejectionNote: note,
              },
        );
        return approve ? 'receiving_variance.approved' : 'receiving_variance.rejected';
      },
      note,
    );
    return this.variance(caller, id);
  }

  async vendorResponse(caller: Caller, id: string, response: string) {
    await this.onVariance(
      caller,
      id,
      'inventory.receive',
      ['PENDING_APPROVAL', 'APPROVED'],
      null,
      async (tx, x) => {
        await this.repo.updateVariance(tx, x.id, {
          vendorResponse: response,
          vendorRespondedAt: new Date(),
        });
        return 'receiving_variance.vendor_response';
      },
    );
    return this.variance(caller, id);
  }

  /** APPROVED → ACCEPT_LOSS / RETURN_TO_VENDOR (resolved) or DEBIT_NOTE (DN draft; resolved at DN approval). */
  async resolveVariance(caller: Caller, id: string, resolution: R.Resolution, note: string | null) {
    await this.onVariance(
      caller,
      id,
      'inventory.receive',
      ['APPROVED'],
      null,
      async (tx, x) => {
        if (x.resolution !== null && x.debitNoteId !== null)
          throw conflict('ALREADY_RESOLVING', 'A debit note is already raised for this variance');
        if (resolution !== 'DEBIT_NOTE') {
          await this.repo.updateVariance(tx, x.id, {
            status: 'RESOLVED',
            resolution,
            resolvedAt: new Date(),
            resolvedBy: caller.userId,
            note: note ?? x.note,
          });
          return 'receiving_variance.resolved';
        }
        if (x.vendorId === null)
          throw conflict('NO_VENDOR', 'This receiving has no vendor to debit');
        const r = await this.repo.get(x.receivingId, tx);
        const dnId = await this.createDn(tx, caller, {
          warehouseId: x.warehouseId,
          vendorId: x.vendorId,
          receivingId: x.receivingId,
          restockRequestId:
            r?.lines.find((l) => l.lineNo === x.lineNo)?.restockRequestId ??
            r?.restockRequestId ??
            null,
          reason: `${x.varNo} · ${R.VARIANCE_LABEL[x.type]}`,
          lines: [{ kind: 'ITEM', variantId: x.variantId, qty: x.qty }],
        });
        await this.repo.updateVariance(tx, x.id, { resolution, debitNoteId: dnId });
        return 'receiving_variance.debit_note_raised';
      },
      note,
    );
    return this.variance(caller, id);
  }

  // ── debit notes ──

  async createDebitNote(caller: Caller, b: DnInput) {
    caller.access.require('receiving.debit_note_manage', b.warehouseId);
    const id = await this.deps.runInTransaction(async (tx) => this.createDn(tx, caller, b));
    return this.debitNote(caller, id);
  }

  /** In-tx draft (variance resolve, gate weight-variance hold): rate = PO price, GST = projection. */
  async createDn(tx: Tx, caller: Caller, b: DnInput): Promise<string> {
    // Reads on this tx: a pool read while the caller holds row locks can starve the pool.
    const lines = await this.priceLines(b.lines, b.restockRequestId ?? null, tx);
    const t = R.dnTotals(lines);
    const dnNo = await this.deps.stockService.nextDocNo(tx, 'DN');
    const id = await this.repo.createDebitNote(
      tx,
      {
        dnNo,
        warehouseId: b.warehouseId,
        vendorId: b.vendorId,
        receivingId: b.receivingId ?? null,
        restockRequestId: b.restockRequestId ?? null,
        reason: b.reason ?? null,
        subtotal: R.rupees(t.subtotal),
        taxTotal: R.rupees(t.taxTotal),
        total: R.rupees(t.total),
        createdBy: caller.userId,
      },
      lines.map((l, i) => ({
        lineNo: i + 1,
        kind: l.kind,
        variantId: l.variantId,
        description: l.description,
        qty: l.qty,
        rate: R.rupees(R.toPaise(l.rate)),
        gstRate: l.gstRate,
        amount: R.rupees(R.dnLine(l).amount),
        tax: R.rupees(R.dnLine(l).tax),
      })),
    );
    await this.deps.auditService.record(tx, actorOf(caller), {
      action: 'debit_note.created',
      targetType: 'debit_note',
      targetId: id,
      after: { dnNo, total: R.rupees(t.total) },
    });
    return id;
  }

  /**
   * D-74 §4: gate hold resolved ACCEPT_WITH_DEBIT_NOTE → HANDLING debit-note draft on the truck's
   * receiving (rate 0: the maker prices it). Null when the truck has no receiving or vendor yet.
   */
  async gateWeightDn(
    tx: Tx,
    caller: Caller,
    g: { gateEntryId: string; gateEntryNo: string; varianceKg: number | null; note: string },
  ): Promise<string | null> {
    const hit = await this.repo.byGateEntry(g.gateEntryId, tx);
    const r = hit === null ? null : await this.repo.get(hit.id, tx);
    if (r?.vendorId == null) return null;
    return this.createDn(tx, caller, {
      warehouseId: r.warehouseId,
      vendorId: r.vendorId,
      receivingId: r.id,
      restockRequestId: r.restockRequestId,
      reason: g.note,
      lines: [
        {
          kind: 'HANDLING',
          description: `Weight variance ${g.varianceKg ?? '?'} kg at gate ${g.gateEntryNo}`,
          qty: 1,
          rate: 0,
          gstRate: 0,
        },
      ],
    });
  }

  private async priceLines(lines: readonly DnLineInput[], poId: string | null, tx?: Tx) {
    const ids = lines.flatMap((l) =>
      l.variantId === undefined || l.variantId === null ? [] : [l.variantId],
    );
    const [variants, po] = await Promise.all([
      this.deps.stockService.projection(ids, tx),
      poId === null ? Promise.resolve(null) : this.deps.restockService.procurement(poId),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    return lines.map((l, i) => {
      const p = l.variantId === undefined || l.variantId === null ? undefined : v.get(l.variantId);
      if (l.kind === 'ITEM' && p === undefined)
        throw new ValidationError([{ path: `body.lines.${i}.variantId`, message: 'unknown SKU' }]);
      const poLine = po?.lines.find((x) => x.variantId === l.variantId);
      const rate =
        l.rate ??
        poLine?.unitPrice?.toString() ??
        p?.sellingPrice?.toString() ??
        p?.mrp?.toString() ??
        '0';
      return {
        kind: l.kind,
        variantId: l.variantId ?? null,
        description: (
          l.description ?? (p === undefined ? 'Handling charge' : `${p.sku} · ${p.name}`)
        ).slice(0, 200),
        qty: l.qty,
        rate: String(rate),
        gstRate: String(l.gstRate ?? poLine?.gstRate?.toString() ?? p?.gstRate?.toString() ?? '0'),
      };
    });
  }

  /** D-76 #74: debit notes waiting for approval (one working day). */
  debitNoteSla(caller: Caller, range: StatsRange, holidays?: string): Promise<ApprovalSla> {
    const scope = caller.access.scope('inventory.view');
    return approvalSlaOf(range, (gte, lt) => this.repo.debitNoteSlaRows(scope, gte, lt), holidays);
  }

  async debitNotes(
    caller: Caller,
    q: {
      warehouseId?: string;
      status?: string;
      vendorId?: string;
      receivingId?: string;
      from?: string;
      to?: string;
      cursor?: string;
      limit: number;
    },
  ) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const after = keyset(q.cursor);
    const rows = await this.repo.debitNotes(caller.access.scope('inventory.view'), {
      ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
      ...(q.receivingId === undefined ? {} : { receivingId: q.receivingId }),
      ...istRange(
        q.from,
        q.to,
        q.receivingId === undefined && (q.status === 'APPROVED' || q.status === 'CANCELLED'),
      ),
      ...(after === undefined ? {} : { after }),
      limit: q.limit,
    });
    const p = page(rows, q.limit);
    const names = await this.deps.stockService.vendorNames(p.items.map((d) => d.vendorId));
    return {
      ...p,
      items: p.items.map((d) => ({
        id: d.id,
        dnNo: d.dnNo,
        warehouseId: d.warehouseId,
        vendor: { id: d.vendorId, name: names.get(d.vendorId)?.name ?? null },
        receivingId: d.receivingId,
        status: d.status,
        total: d.total.toFixed(2),
        createdAt: d.createdAt.toISOString(),
      })),
    };
  }

  async debitNote(caller: Caller, id: string) {
    const d = await this.mustDn(caller, id, 'inventory.view');
    const names = await this.deps.stockService.vendorNames([d.vendorId]);
    return this.dnView(d, names.get(d.vendorId)?.name ?? null);
  }

  private dnView(d: DebitNoteRow, vendorName: string | null) {
    return {
      id: d.id,
      dnNo: d.dnNo,
      warehouseId: d.warehouseId,
      vendor: { id: d.vendorId, name: vendorName },
      receivingId: d.receivingId,
      gateEntryId: d.gateEntryId,
      restockRequestId: d.restockRequestId,
      status: d.status,
      reason: d.reason,
      subtotal: d.subtotal.toFixed(2),
      taxTotal: d.taxTotal.toFixed(2),
      total: d.total.toFixed(2),
      lines: d.lines.map((l) => ({
        lineNo: l.lineNo,
        kind: l.kind,
        variantId: l.variantId,
        description: l.description,
        qty: l.qty,
        rate: l.rate.toFixed(2),
        gstRate: l.gstRate.toFixed(2),
        amount: l.amount.toFixed(2),
        tax: l.tax.toFixed(2),
      })),
      approvalTier: d.approvalTier,
      requiredPermission: d.requiredPermission,
      rejectionNote: d.rejectionNote,
      submittedAt: d.submittedAt?.toISOString() ?? null,
      decidedAt: d.decidedAt?.toISOString() ?? null,
      version: d.version,
      createdAt: d.createdAt.toISOString(),
      ledgerPosting: 'FUTURE',
    };
  }

  async patchDebitNote(
    caller: Caller,
    id: string,
    b: { expectedVersion: number; reason?: string | null; lines?: DnLineInput[] },
  ) {
    await this.onDn(
      caller,
      id,
      'receiving.debit_note_manage',
      ['DRAFT'],
      b.expectedVersion,
      async (tx, d) => {
        if (b.lines !== undefined) {
          const lines = await this.priceLines(b.lines, d.restockRequestId);
          const t = R.dnTotals(lines);
          await this.repo.replaceDebitNoteLines(
            tx,
            d.id,
            lines.map((l, i) => ({
              lineNo: i + 1,
              kind: l.kind,
              variantId: l.variantId,
              description: l.description,
              qty: l.qty,
              rate: R.rupees(R.toPaise(l.rate)),
              gstRate: l.gstRate,
              amount: R.rupees(R.dnLine(l).amount),
              tax: R.rupees(R.dnLine(l).tax),
            })),
          );
          await this.repo.updateDebitNote(tx, d.id, {
            subtotal: R.rupees(t.subtotal),
            taxTotal: R.rupees(t.taxTotal),
            total: R.rupees(t.total),
          });
        }
        if (b.reason !== undefined) await this.repo.updateDebitNote(tx, d.id, { reason: b.reason });
        return 'debit_note.updated';
      },
    );
    return this.debitNote(caller, id);
  }

  async submitDebitNote(caller: Caller, id: string) {
    await this.onDn(caller, id, 'receiving.debit_note_manage', ['DRAFT'], null, async (tx, d) => {
      const t = await this.deps.approvalsService.evaluate(
        'DEBIT_NOTE',
        { units: d.lines.reduce((s, l) => s + l.qty, 0), pct: null, value: Number(d.total) },
        tx,
      );
      await this.repo.updateDebitNote(tx, d.id, {
        status: 'PENDING_APPROVAL',
        submittedAt: new Date(),
        submittedBy: caller.userId,
        approvalTier: t.tier,
        requiredPermission: t.permission,
        rejectionNote: null,
      });
      return 'debit_note.submitted';
    });
    return this.debitNote(caller, id);
  }

  async decideDebitNote(caller: Caller, id: string, approve: boolean, note: string | null) {
    await this.onDn(
      caller,
      id,
      'inventory.view',
      ['PENDING_APPROVAL'],
      null,
      async (tx, d) => {
        const t = await this.deps.approvalsService.evaluate(
          'DEBIT_NOTE',
          { units: d.lines.reduce((s, l) => s + l.qty, 0), pct: null, value: Number(d.total) },
          tx,
        );
        this.checker(caller, [d.createdBy, d.submittedBy], t.permission, t.tier);
        if (!approve && (note ?? '').trim().length < 5)
          throw new ValidationError([{ path: 'body.note', message: 'say why (≥ 5 characters)' }]);
        await this.repo.updateDebitNote(
          tx,
          d.id,
          approve
            ? {
                status: 'APPROVED',
                decidedAt: new Date(),
                decidedBy: caller.userId,
                approvalTier: t.tier,
                requiredPermission: t.permission,
              }
            : {
                status: 'DRAFT',
                decidedAt: new Date(),
                decidedBy: caller.userId,
                rejectionNote: note,
              },
        );
        if (approve)
          for (const x of await this.repo.variancesByDebitNote(tx, d.id))
            if (x.status === 'APPROVED')
              await this.repo.updateVariance(tx, x.id, {
                status: 'RESOLVED',
                resolvedAt: new Date(),
                resolvedBy: caller.userId,
              });
        return approve ? 'debit_note.approved' : 'debit_note.rejected';
      },
      note,
    );
    return this.debitNote(caller, id);
  }

  async cancelDebitNote(caller: Caller, id: string, note: string) {
    await this.onDn(
      caller,
      id,
      'receiving.debit_note_manage',
      ['DRAFT', 'PENDING_APPROVAL'],
      null,
      async (tx, d) => {
        await this.repo.updateDebitNote(tx, d.id, {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelledBy: caller.userId,
        });
        // A variance resolved by this DN goes back to APPROVED (pick another resolution).
        for (const x of await this.repo.variancesByDebitNote(tx, d.id))
          await this.repo.updateVariance(tx, x.id, {
            resolution: null,
            debitNoteId: null,
            status: 'APPROVED',
          });
        return 'debit_note.cancelled';
      },
      note,
    );
    return this.debitNote(caller, id);
  }

  async debitNotePdf(caller: Caller, id: string) {
    const d = await this.mustDn(caller, id, 'inventory.view');
    const names = await this.deps.stockService.vendorNames([d.vendorId]);
    return {
      name: d.dnNo,
      file: await renderDocPdf({
        kicker: 'Debit note',
        title: d.dnNo,
        subtitle: `${names.get(d.vendorId)?.name ?? 'Vendor'} · ${d.status}`,
        facts: [
          ['Vendor', names.get(d.vendorId)?.name ?? d.vendorId],
          ['Status', d.status],
          ['Reason', d.reason],
          ['Raised', d.createdAt.toISOString().slice(0, 10)],
        ],
        columns: [
          { label: 'Description', width: 200 },
          { label: 'Qty', width: 50, align: 'right' },
          { label: 'Rate', width: 70, align: 'right' },
          { label: 'GST %', width: 50, align: 'right' },
          { label: 'Amount', width: 70, align: 'right' },
          { label: 'Tax', width: 70, align: 'right' },
        ],
        rows: d.lines.map((l) => [
          l.description,
          l.qty,
          l.rate.toFixed(2),
          l.gstRate.toFixed(2),
          l.amount.toFixed(2),
          l.tax.toFixed(2),
        ]),
        totals: [
          ['Subtotal (Rs)', d.subtotal.toFixed(2)],
          ['GST (Rs)', d.taxTotal.toFixed(2)],
          ['Total (Rs)', d.total.toFixed(2)],
        ],
        footer: 'Ledger / accounts-payable posting is not automated yet (Future).',
        at: d.updatedAt,
      }),
    };
  }

  // ── disposals (rejected stock WRITE_OFF) ──

  async raiseDisposal(
    caller: Caller,
    receivingId: string,
    b: {
      lines: { receiptId: string; lineNo: number; qty: number }[];
      reasonCode: string;
      note?: string | null;
      mediaIds?: string[];
    },
  ) {
    const d = await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lock(tx, receivingId);
      if (r === null || !caller.access.can('inventory.view', r.warehouseId))
        throw new NotFoundError('Receiving');
      caller.access.require('inventory.receive', r.warehouseId);
      if (!['RECEIVED', 'INSPECTED', 'GRN_POSTED'].includes(r.status))
        throw conflict('INVALID_STATE', 'Nothing to dispose before the CN');
      const receiptIds = new Set(r.lines.map((l) => l.receiptId));
      const cn = await this.deps.stockInbound.cnLines(
        [...receiptIds].filter((x): x is string => x !== null),
        tx,
      );
      const pending = (await this.repo.pendingDisposalQty(tx, receivingId)).flatMap(
        (p) => p.lines as { receiptId: string; lineNo: number; qty: number }[],
      );
      for (const [i, l] of b.lines.entries()) {
        const c = cn.find((x) => x.receiptId === l.receiptId && x.lineNo === l.lineNo);
        const held = pending
          .filter((p) => p.receiptId === l.receiptId && p.lineNo === l.lineNo)
          .reduce((s, p) => s + p.qty, 0);
        if (c === undefined)
          throw new ValidationError([
            { path: `body.lines.${i}`, message: 'is not a CN line of this receiving' },
          ]);
        if (l.qty > c.rejectedUnpostedQty - held)
          throw conflict(
            'EXCEEDS_REJECTED',
            `Only ${c.rejectedUnpostedQty - held} rejected units are free on line ${l.lineNo}`,
          );
      }
      const totalQty = b.lines.reduce((s, l) => s + l.qty, 0);
      const prices = await this.deps.receivingService.prices(cn.map((c) => c.variantId));
      const value = b.lines.reduce(
        (s, l) =>
          s +
          l.qty *
            (prices.get(
              cn.find((c) => c.receiptId === l.receiptId && c.lineNo === l.lineNo)?.variantId ?? '',
            ) ?? 0),
        0,
      );
      const t = await this.deps.approvalsService.evaluate(
        'WRITE_OFF',
        { units: totalQty, pct: null, value: value / 100 },
        tx,
      );
      const row = await this.repo.createDisposal(tx, {
        dspNo: await this.deps.stockService.nextDocNo(tx, 'DSP'),
        receivingId,
        warehouseId: r.warehouseId,
        reasonCode: b.reasonCode,
        note: b.note ?? null,
        mediaIds: b.mediaIds ?? [],
        lines: b.lines,
        totalQty,
        approvalTier: t.tier,
        requiredPermission: t.permission,
        createdBy: caller.userId,
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'receiving_disposal.raised',
        targetType: 'receiving_disposal',
        targetId: row.id,
        after: { dspNo: row.dspNo, totalQty },
        reason: b.note ?? b.reasonCode,
      });
      return row;
    });
    return this.disposalView(d);
  }

  /** D-76 #74: write-offs of rejected stock waiting for approval (one working day). */
  disposalSla(caller: Caller, range: StatsRange, holidays?: string): Promise<ApprovalSla> {
    const scope = caller.access.scope('inventory.view');
    return approvalSlaOf(range, (gte, lt) => this.repo.disposalSlaRows(scope, gte, lt), holidays);
  }

  async disposals(
    caller: Caller,
    q: {
      warehouseId?: string;
      status?: string;
      receivingId?: string;
      from?: string;
      to?: string;
      cursor?: string;
      limit: number;
    },
  ) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const after = keyset(q.cursor);
    const rows = await this.repo.disposals(caller.access.scope('inventory.view'), {
      ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.receivingId === undefined ? {} : { receivingId: q.receivingId }),
      ...istRange(q.from, q.to, q.receivingId === undefined && q.status !== 'PENDING'),
      ...(after === undefined ? {} : { after }),
      limit: q.limit,
    });
    const p = page(rows, q.limit);
    return { ...p, items: p.items.map((d) => this.disposalView(d)) };
  }

  /** Approve = WRITE_OFF through the engine + rejected −= qty, serialised on the receiving row. */
  async decideDisposal(caller: Caller, id: string, approve: boolean, note: string | null) {
    const out = await this.deps.runInTransaction(async (tx) => {
      const d0 = await this.repo.lockDisposal(tx, id);
      if (d0 === null || !caller.access.can('inventory.view', d0.warehouseId))
        throw new NotFoundError('Disposal');
      await this.repo.lock(tx, d0.receivingId);
      const d = await this.repo.lockDisposal(tx, id);
      if (d === null) throw new NotFoundError('Disposal');
      if (d.status !== 'PENDING')
        throw conflict('ALREADY_DECIDED', `The disposal is ${d.status.toLowerCase()}`);
      this.checker(caller, [d.createdBy], d.requiredPermission ?? 'inventory.write_off', d.approvalTier ?? 1);
      if (!approve && (note ?? '').trim().length < 5)
        throw new ValidationError([{ path: 'body.note', message: 'say why (≥ 5 characters)' }]);
      if (approve)
        for (const l of d.lines as { receiptId: string; lineNo: number; qty: number }[])
          await this.deps.stockInbound.dispose(
            tx,
            caller,
            l.receiptId,
            l.lineNo,
            l.qty,
            d.dspNo,
            note ?? d.reasonCode,
          );
      const row = await this.repo.updateDisposal(tx, d.id, {
        status: approve ? 'APPROVED' : 'REJECTED',
        decidedAt: new Date(),
        decidedBy: caller.userId,
        decisionNote: note,
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: approve ? 'receiving_disposal.approved' : 'receiving_disposal.rejected',
        targetType: 'receiving_disposal',
        targetId: d.id,
        after: { dspNo: d.dspNo, totalQty: d.totalQty },
        reason: note,
      });
      return row;
    });
    return this.disposalView(out);
  }

  private disposalView(d: DisposalRow) {
    return {
      id: d.id,
      dspNo: d.dspNo,
      receivingId: d.receivingId,
      warehouseId: d.warehouseId,
      status: d.status,
      action: d.action,
      reasonCode: d.reasonCode,
      note: d.note,
      mediaIds: d.mediaIds,
      lines: d.lines,
      totalQty: d.totalQty,
      approvalTier: d.approvalTier,
      requiredPermission: d.requiredPermission,
      decidedAt: d.decidedAt?.toISOString() ?? null,
      decisionNote: d.decisionNote,
      createdAt: d.createdAt.toISOString(),
    };
  }

  // ── helpers ──

  /** Approver holds the tier permission GLOBALLY; from tier 2 up also not the maker (Level 2 SoD). */
  private checker(caller: Caller, makers: readonly (string | null)[], permission: string, tier: number) {
    if (!caller.access.isGlobal(permission))
      throw new ForbiddenError(`Approval needs ${permission}`, {
        details: { reason: 'TIER_PERMISSION', permission },
      });
    if (tier >= 2 && makers.includes(caller.userId) && !isSuperAdmin(caller))
      throw new ForbiddenError('Another person must approve this (segregation of duties)', {
        details: { reason: 'SAME_PERSON' },
      });
  }

  private async tierOf(subject: ApprovalSubject, x: VarianceRow, tx?: Tx) {
    const r = await this.repo.get(x.receivingId, tx);
    const expected = r?.lines.find((l) => l.lineNo === x.lineNo)?.expectedQty ?? 0;
    return this.deps.approvalsService.evaluate(
      subject,
      { units: x.qty, pct: expected > 0 ? (x.qty / expected) * 100 : null, value: Number(x.value) },
      tx,
    );
  }

  private async mustVariance(caller: Caller, id: string, key: string) {
    const x = await this.repo.variance(id);
    if (x === null || !caller.access.can('inventory.view', x.warehouseId))
      throw new NotFoundError('Variance');
    caller.access.require(key, x.warehouseId);
    return x;
  }

  private async mustDn(caller: Caller, id: string, key: string) {
    const d = await this.repo.debitNote(id);
    if (d === null || !caller.access.can('inventory.view', d.warehouseId))
      throw new NotFoundError('Debit note');
    caller.access.require(key, d.warehouseId);
    return d;
  }

  private async onVariance(
    caller: Caller,
    id: string,
    key: string,
    allowed: readonly string[],
    expectedVersion: number | null,
    fn: (tx: Tx, x: VarianceRow) => Promise<string>,
    reason: string | null = null,
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const x = await this.repo.lockVariance(tx, id);
      if (x === null || !caller.access.can('inventory.view', x.warehouseId))
        throw new NotFoundError('Variance');
      caller.access.require(key, x.warehouseId);
      if (!allowed.includes(x.status))
        throw conflict('INVALID_STATE', `The variance is ${x.status.toLowerCase()}`, {
          status: x.status,
        });
      if (expectedVersion !== null && x.version !== expectedVersion)
        throw conflict('VERSION_CONFLICT', 'The variance changed; reload it');
      const action = await fn(tx, x);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action,
        targetType: 'receiving_variance',
        targetId: id,
        after: { varNo: x.varNo },
        reason,
      });
    });
  }

  private async onDn(
    caller: Caller,
    id: string,
    key: string,
    allowed: readonly string[],
    expectedVersion: number | null,
    fn: (tx: Tx, d: DebitNoteRow) => Promise<string>,
    reason: string | null = null,
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const d = await this.repo.lockDebitNote(tx, id);
      if (d === null || !caller.access.can('inventory.view', d.warehouseId))
        throw new NotFoundError('Debit note');
      caller.access.require(key, d.warehouseId);
      if (!allowed.includes(d.status))
        throw conflict('INVALID_STATE', `The debit note is ${d.status.toLowerCase()}`, {
          status: d.status,
        });
      if (expectedVersion !== null && d.version !== expectedVersion)
        throw conflict('VERSION_CONFLICT', 'The debit note changed; reload it');
      const action = await fn(tx, d);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action,
        targetType: 'debit_note',
        targetId: id,
        after: { dnNo: d.dnNo },
        reason,
      });
    });
  }
}
