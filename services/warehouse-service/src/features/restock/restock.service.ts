import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';
import { renderDocPdf } from '../../adapters/doc-pdf.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, offsetOf, toPageResult } from '../../middleware/paging.js';
import type { StockMove } from '../stock/index.js';
import type { RequestRow, TransferRow } from './restock.repository.js';

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const ymd = (d: Date | null) => (d === null ? null : d.toISOString().slice(0, 10));
const monthStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
/** Money in integer paise (Decimal(14,2) columns) so totals never drift. */
const paise = (v: { toString(): string } | number | null | undefined): number | null =>
  v === null || v === undefined ? null : Math.round(Number(v.toString()) * 100);
const rupees = (p: number | null) => (p === null ? null : (p / 100).toFixed(2));

export interface RequestInput {
  type: 'PROCUREMENT' | 'TRANSFER';
  destWarehouseId: string;
  sourceWarehouseId?: string | null;
  vendorId?: string | null;
  requiredBy: string;
  periodMonth?: string;
  notes?: string | null;
  /** D-74: `unitPrice` (₹ excl. GST) on PROCUREMENT lines only. */
  lines: { variantId: string; requestedQty: number; unitPrice?: number | null }[];
}

const STATUS_LABEL: Record<string, string> = {
  DRAFT: 'Draft',
  PENDING_APPROVAL: 'Pending approval',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
  IN_TRANSIT: 'In transit',
  PARTIALLY_RECEIVED: 'Partially received',
  RECEIVED: 'Received',
  CLOSED: 'Closed',
};

/**
 * Restock (W4.07 / W4.08, D-57a): procurement or warehouse-transfer requests with maker-checker
 * approval. "Inventory is not updated until approved stock is received": procurement lands via
 * the stock receipt (CN) API, transfers via dispatch (FEFO, AVAILABLE → IN_TRANSIT) and receive
 * (IN_TRANSIT → QC hold at the destination).
 */
export class RestockService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'restockRepository'
      | 'stockService'
      | 'stockEngine'
      | 'stockQueries'
      | 'warehousesService'
      | 'runInTransaction'
      | 'auditService'
      | 'assetsService'
      | 'approvalsService'
    >,
  ) {}

  private get repo() {
    return this.deps.restockRepository;
  }

  // ── requests ──

  /** D-74 dashboards: restock requests / POs waiting for approval. */
  async pendingApproval(scope: 'ALL' | readonly string[], warehouseId?: string): Promise<number> {
    return this.repo.pendingApproval(scope, warehouseId);
  }

  async prefill(
    caller: Caller,
    warehouseId: string,
    variantIds: readonly string[],
    vendorId?: string,
  ) {
    caller.access.require('inventory.view', warehouseId);
    const [levels, last] = await Promise.all([
      this.deps.stockService.levelsFor(warehouseId, variantIds),
      vendorId === undefined ? new Map<string, never>() : this.repo.lastPrices(vendorId, variantIds),
    ]);
    return variantIds.map((variantId) => {
      const l = levels.get(variantId);
      const p = last.get(variantId);
      return {
        lastPrice:
          p === undefined
            ? null
            : { unitPrice: p.unitPrice.toFixed(2), poNo: p.poNo, at: p.poIssuedAt?.toISOString() ?? null },
        variantId,
        sku: l?.sku ?? null,
        name: l?.name ?? null,
        warehouseId,
        available: l?.available ?? 0,
        minimum: l?.reorderLevel ?? 0,
        target: l?.targetStock ?? 0,
        inbound: l?.inbound ?? 0,
        suggestedQty: l?.suggested ?? 0,
      };
    });
  }

  async create(caller: Caller, input: RequestInput) {
    await this.deps.warehousesService.requireVisible(
      caller,
      input.destWarehouseId,
      'inventory.restock_request',
    );
    this.assertShape(input);
    await this.deps.stockService.ensureVariants(input.lines.map((l) => l.variantId));
    const levels = await this.deps.stockService.levelsFor(
      input.destWarehouseId,
      input.lines.map((l) => l.variantId),
    );
    const id = await this.deps.runInTransaction(async (tx) => {
      const requestNo = await this.deps.stockService.nextDocNo(tx, 'RST');
      const r = await this.repo.createRequest(tx, {
        id: uuidv7(),
        requestNo,
        type: input.type,
        destWarehouseId: input.destWarehouseId,
        sourceWarehouseId: input.type === 'TRANSFER' ? (input.sourceWarehouseId ?? null) : null,
        vendorId: input.type === 'PROCUREMENT' ? (input.vendorId ?? null) : null,
        requiredBy: new Date(`${input.requiredBy}T00:00:00.000Z`),
        periodMonth:
          input.periodMonth === undefined
            ? monthStart(new Date())
            : new Date(`${input.periodMonth}-01T00:00:00.000Z`),
        notes: input.notes ?? null,
        createdBy: caller.userId,
      });
      await this.repo.replaceLines(
        tx,
        r.id,
        input.lines.map((l) => ({
          variantId: l.variantId,
          requestedQty: l.requestedQty,
          availableAtRequest: levels.get(l.variantId)?.available ?? 0,
          suggestedQty: levels.get(l.variantId)?.suggested ?? 0,
          unitPrice: l.unitPrice ?? null,
        })),
      );
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'restock.created',
        targetType: 'restock_request',
        targetId: r.id,
        after: { requestNo, type: input.type, lines: input.lines.length },
      });
      return r.id;
    });
    return this.view(caller, id);
  }

  async update(
    caller: Caller,
    id: string,
    input: Partial<RequestInput> & { expectedVersion: number },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.mustLock(tx, caller, id, 'inventory.restock_request');
      if (r.status !== 'DRAFT') throw this.state('Only a draft can be edited');
      if (r.version !== input.expectedVersion)
        throw new ConflictError('The request changed', { details: { reason: 'VERSION_CONFLICT' } });
      const merged = {
        type: input.type ?? r.type,
        destWarehouseId: r.destWarehouseId,
        sourceWarehouseId:
          input.sourceWarehouseId === undefined ? r.sourceWarehouseId : input.sourceWarehouseId,
        vendorId: input.vendorId === undefined ? r.vendorId : input.vendorId,
        requiredBy: input.requiredBy ?? ymd(r.requiredBy) ?? '',
        lines:
          input.lines ??
          r.lines.map((l) => ({
            variantId: l.variantId,
            requestedQty: l.requestedQty,
            unitPrice: l.unitPrice === null ? null : Number(l.unitPrice),
          })),
      };
      this.assertShape(merged);
      await this.repo.updateRequest(tx, id, {
        type: merged.type,
        sourceWarehouseId: merged.type === 'TRANSFER' ? merged.sourceWarehouseId : null,
        vendorId: merged.type === 'PROCUREMENT' ? merged.vendorId : null,
        requiredBy: new Date(`${merged.requiredBy}T00:00:00.000Z`),
        ...(input.notes === undefined ? {} : { notes: input.notes }),
      });
      if (input.lines !== undefined) {
        const levels = await this.deps.stockService.levelsFor(
          r.destWarehouseId,
          input.lines.map((l) => l.variantId),
        );
        await this.repo.replaceLines(
          tx,
          id,
          input.lines.map((l) => ({
            variantId: l.variantId,
            requestedQty: l.requestedQty,
            availableAtRequest: levels.get(l.variantId)?.available ?? 0,
            suggestedQty: levels.get(l.variantId)?.suggested ?? 0,
            unitPrice: l.unitPrice ?? null,
          })),
        );
      }
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'restock.updated',
        targetType: 'restock_request',
        targetId: id,
        after: input,
      });
    });
    return this.view(caller, id);
  }

  async submit(caller: Caller, id: string) {
    return this.transition(
      caller,
      id,
      'inventory.restock_request',
      ['DRAFT'],
      'PENDING_APPROVAL',
      'restock.submitted',
      { submittedAt: new Date(), submittedBy: caller.userId },
    );
  }

  async cancel(caller: Caller, id: string, note: string | null) {
    return this.transition(
      caller,
      id,
      'inventory.restock_request',
      ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'],
      'CANCELLED',
      'restock.cancelled',
      { decisionNote: note },
    );
  }

  async decide(
    caller: Caller,
    id: string,
    approve: boolean,
    input: {
      note?: string | null;
      lines?: { variantId: string; approvedQty: number; unitPrice?: number | null }[];
    },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lockRequest(tx, id);
      if (r === null) throw new NotFoundError('Restock request');
      if (r.status !== 'PENDING_APPROVAL')
        throw this.state(`The request is ${STATUS_LABEL[r.status] ?? r.status}`);
      if (r.createdBy === caller.userId || r.submittedBy === caller.userId)
        throw new ForbiddenError(
          'Another person must approve this request (segregation of duties)',
        );
      const procurement = r.type === 'PROCUREMENT';
      if (!procurement && input.lines?.some((l) => l.unitPrice !== undefined && l.unitPrice !== null))
        throw new ValidationError([{ path: 'body.lines.unitPrice', message: 'is for procurement requests only' }]);
      const facts = new Map(
        (await this.deps.stockService.projection(r.lines.map((l) => l.variantId))).map((v) => [v.variantId, v]),
      );
      // D-74 decision 3/4: tier from the matrix on the approved size; an approved PROCUREMENT request is the PO.
      const lines = r.lines.map((l) => {
        const set = input.lines?.find((x) => x.variantId === l.variantId);
        const qty = set?.approvedQty ?? l.requestedQty;
        const price = set?.unitPrice === undefined ? paise(l.unitPrice) : paise(set.unitPrice);
        const f = facts.get(l.variantId);
        const gst = f?.gstRate === null || f?.gstRate === undefined ? null : Number(f.gstRate);
        const total = price === null ? null : price * qty;
        return { l, qty, price, gst, hsn: f?.hsnCode ?? null, total, tax: total === null ? null : Math.round((total * (gst ?? 0)) / 100), valueP: price ?? paise(f?.sellingPrice ?? f?.mrp) };
      });
      const valued = lines.every((x) => x.valueP !== null);
      const tier = await this.deps.approvalsService.evaluate(
        'RESTOCK',
        {
          units: lines.reduce((s, x) => s + x.qty, 0),
          pct: null,
          value: valued ? lines.reduce((s, x) => s + (x.valueP ?? 0) * x.qty, 0) / 100 : null,
        },
        tx,
      );
      if (!caller.access.isGlobal(tier.permission))
        throw new ForbiddenError(`Needs ${tier.label} (${tier.permission})`);
      let po: { poNo: string; subtotal: number | null; tax: number | null } | null = null;
      if (approve) {
        for (const x of lines)
          await this.repo.updateLine(tx, id, x.l.variantId, {
            approvedQty: x.qty,
            ...(procurement
              ? { unitPrice: rupees(x.price), gstRate: x.gst, hsnCode: x.hsn, lineTotal: rupees(x.total) }
              : {}),
          });
        if (procurement) {
          const priced = lines.every((x) => x.total !== null);
          po = {
            poNo: await this.deps.stockService.nextDocNo(tx, 'PO'),
            subtotal: priced ? lines.reduce((s, x) => s + (x.total ?? 0), 0) : null,
            tax: priced ? lines.reduce((s, x) => s + (x.tax ?? 0), 0) : null,
          };
        }
      }
      await this.repo.updateRequest(tx, id, {
        status: approve ? 'APPROVED' : 'REJECTED',
        decidedAt: new Date(),
        decidedBy: caller.userId,
        decisionNote: input.note ?? null,
        ...(po === null
          ? {}
          : {
              poNo: po.poNo,
              poIssuedAt: new Date(),
              subtotal: rupees(po.subtotal),
              taxTotal: rupees(po.tax),
              total: po.subtotal === null || po.tax === null ? null : rupees(po.subtotal + po.tax),
            }),
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: approve ? 'restock.approved' : 'restock.rejected',
        targetType: 'restock_request',
        targetId: id,
        after: { ...input, tier: tier.tier, poNo: po?.poNo ?? null },
        reason: input.note ?? null,
      });
    });
    return this.view(caller, id);
  }

  /** D-74 §10: short-close an approved / partly received PO (gate stops matching it). */
  async close(caller: Caller, id: string, reason: string) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lockRequest(tx, id);
      if (r === null) throw new NotFoundError('Restock request');
      if (!caller.access.isGlobal('inventory.restock_approve')) throw new ForbiddenError();
      if (r.type !== 'PROCUREMENT' || !['APPROVED', 'PARTIALLY_RECEIVED'].includes(r.status))
        throw this.state(`Only an open PO can be closed (it is ${STATUS_LABEL[r.status] ?? r.status})`);
      await this.repo.updateRequest(tx, id, {
        status: 'CLOSED',
        closedAt: new Date(),
        closedBy: caller.userId,
        closeReason: reason,
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'restock.closed',
        targetType: 'restock_request',
        targetId: id,
        before: { status: r.status },
        after: { status: 'CLOSED' },
        reason,
      });
    });
    return this.view(caller, id);
  }

  /** D-74 §10: PO PDF (approved PROCUREMENT requests only). */
  async poPdf(caller: Caller, id: string) {
    const v = await this.view(caller, id);
    const r = await this.repo.request(id);
    if (r?.poNo === null || r?.poNo === undefined) throw this.state('No PO has been issued for this request');
    return {
      name: r.poNo,
      file: await renderDocPdf({
        kicker: 'Purchase order',
        title: r.poNo,
        subtitle: `${v.vendor?.name ?? 'Vendor'} → ${v.destination.name ?? 'Warehouse'}`,
        facts: [
          ['Request', r.requestNo],
          ['Issued', r.poIssuedAt?.toISOString().slice(0, 10) ?? null],
          ['Required by', ymd(r.requiredBy)],
          ['Status', STATUS_LABEL[r.status] ?? r.status],
        ],
        columns: [
          { label: 'SKU', width: 80 },
          { label: 'Product', width: 150 },
          { label: 'HSN', width: 50 },
          { label: 'Qty', width: 40, align: 'right' },
          { label: 'Rate ₹', width: 60, align: 'right' },
          { label: 'GST %', width: 40, align: 'right' },
          { label: 'Amount ₹', width: 70, align: 'right' },
        ],
        rows: v.lines.map((l) => [
          l.sku ?? '—',
          l.name ?? '—',
          l.hsnCode ?? '—',
          String(l.approvedQty ?? l.requestedQty),
          l.unitPrice ?? '—',
          l.gstRate ?? '—',
          l.lineTotal ?? '—',
        ]),
        totals: [
          ['Subtotal', r.subtotal?.toFixed(2) ?? '—'],
          ['GST', r.taxTotal?.toFixed(2) ?? '—'],
          ['Total', r.total?.toFixed(2) ?? '—'],
        ],
        footer: 'Prices exclude GST unless stated. Generated by FarmX WMS.',
        at: new Date(),
      }),
    };
  }

  async list(
    caller: Caller,
    q: { month?: string; status?: string; type?: string; warehouseId?: string },
    p: Paging,
  ) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const scope = caller.access.scope('inventory.view');
    const filter = {
      ...(q.month === undefined ? {} : { month: q.month }),
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.type === undefined ? {} : { type: q.type }),
      ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
    };
    const offset = offsetOf(p);
    const after = decodeCursor(p.cursor)?.[0];
    const [rows, total] = await Promise.all([
      this.repo.requests(scope, {
        ...filter,
        ...(typeof after === 'string' ? { cursor: after } : {}),
        limit: p.limit,
        offset,
      }),
      offset === null ? Promise.resolve(undefined) : this.repo.countRequests(scope, filter),
    ]);
    const page = toPageResult(rows, p, (r) => [r.id], total);
    const whs = await this.names(
      page.items.flatMap((r) => [r.destWarehouseId, r.sourceWarehouseId]),
    );
    return { ...page, items: page.items.map((r) => this.summaryView(r, whs)) };
  }

  async view(caller: Caller, id: string) {
    const r = await this.repo.request(id);
    if (r === null) throw new NotFoundError('Restock request');
    if (r.sourceWarehouseId === null || !caller.access.can('inventory.view', r.sourceWarehouseId))
      caller.access.require('inventory.view', r.destWarehouseId);
    const [whs, levels, vendors] = await Promise.all([
      this.names([r.destWarehouseId, r.sourceWarehouseId]),
      this.deps.stockService.levelsFor(
        r.destWarehouseId,
        r.lines.map((l) => l.variantId),
      ),
      this.deps.stockService.vendorNames([r.vendorId]),
    ]);
    return {
      ...this.summaryView(r, whs),
      vendor:
        r.vendorId === null ? null : (vendors.get(r.vendorId) ?? { id: r.vendorId, name: null }),
      notes: r.notes,
      decisionNote: r.decisionNote,
      submittedAt: r.submittedAt,
      decidedAt: r.decidedAt,
      version: r.version,
      lines: r.lines.map((l) => ({
        variantId: l.variantId,
        sku: levels.get(l.variantId)?.sku ?? null,
        name: levels.get(l.variantId)?.name ?? null,
        available: levels.get(l.variantId)?.available ?? l.availableAtRequest,
        suggestedQty: l.suggestedQty,
        requestedQty: l.requestedQty,
        approvedQty: l.approvedQty,
        dispatchedQty: l.dispatchedQty,
        receivedQty: l.receivedQty,
        acceptedQty: l.acceptedQty,
        unitPrice: l.unitPrice?.toFixed(2) ?? null,
        gstRate: l.gstRate?.toFixed(2) ?? null,
        hsnCode: l.hsnCode,
        lineTotal: l.lineTotal?.toFixed(2) ?? null,
      })),
      po:
        r.poNo === null
          ? null
          : {
              poNo: r.poNo,
              issuedAt: r.poIssuedAt,
              total: r.total?.toFixed(2) ?? null,
              pdfPath: `stock/restock-requests/${r.id}/po.pdf`,
            },
      closedAt: r.closedAt,
      closeReason: r.closeReason,
      approvalSummary: {
        products: r.lines.length,
        requestedPacks: r.lines.reduce((s, l) => s + l.requestedQty, 0),
        requestType: r.type === 'PROCUREMENT' ? 'Procurement' : 'Warehouse transfer',
        status: STATUS_LABEL[r.status] ?? r.status,
        note: 'Inventory is not updated until approved stock is received.',
      },
    };
  }

  // ── transfers ──

  /** Source warehouse ships an approved TRANSFER request: FEFO picks, AVAILABLE → IN_TRANSIT. */
  async dispatch(
    caller: Caller,
    id: string,
    input: { etaAt?: string; lines?: { variantId: string; qty: number }[] },
  ) {
    const transferId = await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lockRequest(tx, id);
      if (r === null) throw new NotFoundError('Restock request');
      if (r.type !== 'TRANSFER' || r.sourceWarehouseId === null)
        throw this.state('Only a warehouse transfer can be dispatched');
      caller.access.require('inventory.transfer', r.sourceWarehouseId);
      if (r.status !== 'APPROVED') throw this.state('Approve the request before dispatch');
      const wanted = r.lines
        .map((l) => ({
          variantId: l.variantId,
          qty:
            input.lines?.find((x) => x.variantId === l.variantId)?.qty ??
            l.approvedQty ??
            l.requestedQty,
        }))
        .filter((l) => l.qty > 0);
      const moves: StockMove[] = [];
      const trLines: {
        lineNo: number;
        variantId: string;
        batchId: string;
        ownerType: 'SOR' | 'FARMX' | 'JIT';
        vendorId: string | null;
        qty: number;
      }[] = [];
      for (const l of wanted) {
        const picks = await this.deps.stockService.pickFefo(
          tx,
          r.sourceWarehouseId,
          l.variantId,
          l.qty,
        );
        for (const p of picks) {
          moves.push({
            type: 'TRANSFER_OUT',
            from: 'AVAILABLE',
            to: 'IN_TRANSIT',
            qty: p.qty,
            source: { id: p.positionId },
          });
          trLines.push({
            lineNo: trLines.length + 1,
            variantId: l.variantId,
            batchId: p.batchId,
            ownerType: p.ownerType,
            vendorId: p.vendorId,
            qty: p.qty,
          });
        }
        await this.repo.updateLine(tx, id, l.variantId, { dispatchedQty: { increment: l.qty } });
      }
      if (moves.length === 0)
        throw new ValidationError([{ path: 'body.lines', message: 'nothing to dispatch' }]);
      const trNo = await this.deps.stockService.nextDocNo(tx, 'TR');
      const t = await this.repo.createTransfer(
        tx,
        {
          id: uuidv7(),
          trNo,
          restockRequestId: id,
          sourceWarehouseId: r.sourceWarehouseId,
          destWarehouseId: r.destWarehouseId,
          dispatchedBy: caller.userId,
          etaAt: input.etaAt === undefined ? null : new Date(input.etaAt),
        },
        trLines,
      );
      await this.deps.stockEngine.apply(tx, moves, {
        commandId: uuidv7(),
        kind: 'TRANSFER_OUT',
        refType: 'TRANSFER',
        refId: t.id,
        refNo: trNo,
        reason: `Transfer to ${r.destWarehouseId}`,
        actorUserId: caller.userId,
        requestId: caller.requestId,
        enforce: { access: caller.access },
      });
      await this.repo.updateRequest(tx, id, { status: 'IN_TRANSIT' });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'transfer.dispatched',
        targetType: 'transfer',
        targetId: t.id,
        after: { trNo, lines: trLines.length },
      });
      return t.id;
    });
    return this.transferView(caller, transferId);
  }

  // ── D-67 Phase 7: transfer trucks ──

  /**
   * Source packs a dispatched transfer into boxes / shippers (with loggers) before the truck
   * leaves; shippers and loggers must be AVAILABLE here (calibrated loggers). Repacking replaces
   * the boxes and frees the old assets.
   */
  async pack(
    caller: Caller,
    transferId: string,
    packages: {
      packageType: 'BAG' | 'BOX' | 'PALLET' | 'DRUM' | 'CAN' | 'CASK' | 'TANK';
      shipperTag?: string | null;
      loggerSerial?: string | null;
      sealNo?: string | null;
      coolantCount?: number;
      tempMinC?: number | null;
      tempMaxC?: number | null;
    }[],
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.repo.lockTransfer(tx, transferId);
      if (t === null) throw new NotFoundError('Transfer');
      caller.access.require('inventory.transfer', t.sourceWarehouseId);
      if (t.status !== 'IN_TRANSIT' || t.departedAt !== null)
        throw this.state('Boxes can be changed only before the truck leaves');
      const boxes = packages.map((p, i) => ({
        boxNo: i + 1,
        packageType: p.packageType,
        shipperTag: p.shipperTag?.trim().toUpperCase() ?? null,
        loggerSerial: p.loggerSerial?.trim().toUpperCase() ?? null,
        sealNo: p.sealNo ?? null,
        coolantCount: p.coolantCount ?? 0,
        tempMinC: p.tempMinC ?? null,
        tempMaxC: p.tempMaxC ?? null,
        createdBy: caller.userId,
      }));
      await this.repo.replacePackages(tx, transferId, boxes);
      await this.deps.assetsService.packForShipment(
        tx,
        { userId: caller.userId },
        { id: transferId, warehouseId: t.sourceWarehouseId },
        boxes,
        'transfer',
      );
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'transfer.packed',
        targetType: 'transfer',
        targetId: transferId,
        after: { boxes: boxes.length },
      });
    });
    return this.transferView(caller, transferId);
  }

  /** Dispatch: transfers of the trip's warehouse, in transit, on no other trip → this trip. */
  async attachToTrip(
    tx: Tx,
    transferIds: readonly string[],
    trip: { id: string; warehouseId: string },
    appDriverTrip: boolean,
  ): Promise<TransferRow[]> {
    const rows = await this.repo.lockTransfers(tx, transferIds);
    if (rows.length !== new Set(transferIds).size) throw new NotFoundError('Transfer');
    const bad = rows.filter(
      (t) =>
        t.status !== 'IN_TRANSIT' ||
        t.sourceWarehouseId !== trip.warehouseId ||
        t.departedAt !== null ||
        (t.tripId !== null && t.tripId !== trip.id),
    );
    if (bad.length > 0)
      throw new ValidationError([
        {
          path: 'body.transferIds',
          message: `not available for this trip: ${bad.map((t) => t.trNo).join(', ')}`,
        },
      ]);
    await this.repo.attachTrip(tx, transferIds, trip.id, appDriverTrip);
    return rows;
  }

  detachTrip(tx: Tx, tripId: string) {
    return this.repo.detachTrip(tx, tripId);
  }

  setTripDriver(tx: Tx, tripId: string, appDriverTrip: boolean) {
    return this.repo.setTripDriver(tx, tripId, appDriverTrip);
  }

  markDeparted(tx: Tx, tripId: string) {
    return this.repo.markDeparted(tx, tripId);
  }

  /** logistics.custody_changed.v1 for a node drop (destination supervisor's decision). */
  applyDropCustody(
    tx: Tx,
    c: { tripId: string; destWarehouseId: string; status: string; custodyId: string },
  ) {
    const status = c.status === 'ACCEPTED' || c.status === 'SUBMITTED' ? c.status : 'NONE';
    return this.repo.setDropCustody(
      tx,
      c.tripId,
      c.destWarehouseId,
      status,
      status === 'NONE' ? null : c.custodyId,
    );
  }

  forTrip(tripId: string, tx?: Tx) {
    return this.repo.forTrip(tripId, tx);
  }

  /** Destination receives a transfer: IN_TRANSIT → QC hold (same batch / owner), with a CN. */
  async receive(
    caller: Caller,
    transferId: string,
    input: {
      lines: { lineNo: number; receivedQty: number; binId?: string | null }[];
      notes?: string | null;
      close?: boolean;
    },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.repo.lockTransfer(tx, transferId);
      if (t === null) throw new NotFoundError('Transfer');
      caller.access.require('inventory.receive', t.destWarehouseId);
      if (t.status !== 'IN_TRANSIT' && t.status !== 'PARTIALLY_RECEIVED')
        throw this.state('The transfer is already closed');
      // D-67: a FarmX app driver hands over first (destination supervisor confirms the drop).
      if (t.appDriverTrip && t.dropCustodyStatus !== 'ACCEPTED')
        throw new ConflictError("Confirm the driver's node drop before receiving", {
          details: { reason: 'DROP_CUSTODY_REQUIRED', dropCustodyStatus: t.dropCustodyStatus },
        });
      // Shippers / loggers move to this warehouse (cleaning) with the first receipt.
      if (t.status === 'IN_TRANSIT')
        await this.deps.assetsService.receiveTransfer(
          tx,
          { transferId: t.id, toWarehouseId: t.destWarehouseId },
          caller.userId,
        );
      if (input.lines.length === 0 && input.close !== true)
        throw new ValidationError([
          { path: 'body.lines', message: 'add a received line or close the transfer' },
        ]);
      const moves: StockMove[] = [];
      const receiptLines = [];
      for (const r of input.lines) {
        const line = t.lines.find((l) => l.lineNo === r.lineNo);
        if (line === undefined)
          throw new ValidationError([
            { path: 'body.lines', message: `line ${String(r.lineNo)} is not on this transfer` },
          ]);
        if (r.receivedQty > line.qty - line.receivedQty)
          throw new ValidationError([
            {
              path: 'body.lines',
              message: `line ${String(r.lineNo)}: only ${String(line.qty - line.receivedQty)} left to receive`,
            },
          ]);
        if (r.receivedQty === 0) continue;
        const target = {
          warehouseId: t.destWarehouseId,
          variantId: line.variantId,
          batchId: line.batchId,
          binId: r.binId ?? null,
          ownerType: line.ownerType,
          vendorId: line.vendorId,
        };
        moves.push({
          type: 'TRANSFER_IN',
          from: 'IN_TRANSIT',
          to: 'QC_HOLD',
          qty: r.receivedQty,
          target,
        });
        receiptLines.push({
          lineNo: receiptLines.length + 1,
          variantId: line.variantId,
          batchId: line.batchId,
          binId: r.binId ?? null,
          qty: r.receivedQty,
          ownerType: line.ownerType,
          vendorId: line.vendorId,
          initialStatus: 'QC_HOLD' as const,
        });
        await this.repo.receiveTransferLine(tx, transferId, r.lineNo, r.receivedQty);
      }
      if (moves.length > 0) {
        const receipt = await this.deps.stockService.recordReceipt(tx, {
          warehouseId: t.destWarehouseId,
          sourceType: 'TRANSFER',
          transferId,
          restockRequestId: t.restockRequestId,
          notes: input.notes ?? null,
          receivedBy: caller.userId,
          lines: receiptLines,
        });
        await this.deps.stockEngine.apply(tx, moves, {
          commandId: uuidv7(),
          kind: 'TRANSFER_IN',
          refType: 'TRANSFER',
          refId: transferId,
          refNo: t.trNo,
          reason: `Receipt ${receipt.cnNo}`,
          actorUserId: caller.userId,
          requestId: caller.requestId,
          enforce: { access: caller.access },
        });
      }
      const after = await this.repo.transfer(transferId, tx);
      const remaining = (after?.lines ?? []).reduce((s, l) => s + (l.qty - l.receivedQty), 0);
      const done = remaining === 0 || input.close === true;
      await this.repo.updateTransfer(tx, transferId, {
        status: done ? 'RECEIVED' : 'PARTIALLY_RECEIVED',
        ...(done ? { receivedAt: new Date(), receivedBy: caller.userId } : {}),
      });
      if (t.restockRequestId !== null) {
        for (const r of input.lines) {
          const line = t.lines.find((l) => l.lineNo === r.lineNo);
          if (line !== undefined && r.receivedQty > 0)
            await this.repo.updateLine(tx, t.restockRequestId, line.variantId, {
              receivedQty: { increment: r.receivedQty },
            });
        }
        await this.repo.updateRequest(tx, t.restockRequestId, {
          status: done ? 'RECEIVED' : 'PARTIALLY_RECEIVED',
        });
      }
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'transfer.received',
        targetType: 'transfer',
        targetId: transferId,
        after: {
          lines: input.lines,
          closedShort: input.close === true && remaining > 0 ? remaining : 0,
        },
        reason: input.notes ?? null,
      });
    });
    return this.transferView(caller, transferId);
  }

  /** Procurement receipt (stock receipt API with `restockRequestId`), inside its transaction. */
  // ── D-62 gate: the approved procurement request is the gate's purchase order ──

  /** Approved / partly received PROCUREMENT requests of a warehouse (PO dropdown). */
  /** D-74: request id → PO number (approved PROCUREMENT only). */
  poNumbers(ids: readonly string[]) {
    return this.repo.poNumbers(ids);
  }

  openProcurement(q: { warehouseId: string; vendorId?: string; q?: string; limit: number }) {
    return this.repo.openProcurement(q);
  }

  /** One request (no lock). */
  procurement(id: string, tx?: Tx): Promise<RequestRow | null> {
    return this.repo.request(id, tx);
  }

  /**
   * The request row locked FOR UPDATE: serialises every gate quantity check against it
   * (wizard shipments, ASN match / convert) so two of them cannot take the same open qty.
   */
  lockProcurement(tx: Tx, id: string): Promise<RequestRow | null> {
    return this.repo.lockRequest(tx, id);
  }

  async applyProcurementReceipt(
    tx: Tx,
    requestId: string,
    warehouseId: string,
    lines: readonly { variantId: string; qty: number }[],
  ): Promise<void> {
    const r = await this.repo.lockRequest(tx, requestId);
    if (r === null) throw new NotFoundError('Restock request');
    if (r.type !== 'PROCUREMENT' || r.destWarehouseId !== warehouseId)
      throw new ValidationError([
        {
          path: 'body.restockRequestId',
          message: 'is not a procurement request for this warehouse',
        },
      ]);
    if (r.status !== 'APPROVED' && r.status !== 'PARTIALLY_RECEIVED')
      throw this.state('The request is not approved');
    for (const l of lines)
      if (r.lines.some((x) => x.variantId === l.variantId))
        await this.repo.updateLine(tx, requestId, l.variantId, {
          receivedQty: { increment: l.qty },
        });
    const after = await this.repo.request(requestId, tx);
    const open = (after?.lines ?? []).some(
      (l) => l.receivedQty < (l.approvedQty ?? l.requestedQty),
    );
    await this.repo.updateRequest(tx, requestId, {
      status: open ? 'PARTIALLY_RECEIVED' : 'RECEIVED',
    });
  }

  /** D-74 GRN: PO lines get the accepted quantity (receivedQty stays the physical CN figure). */
  async applyGrn(
    tx: Tx,
    requestId: string,
    lines: readonly { variantId: string; qty: number }[],
  ): Promise<void> {
    const r = await this.repo.lockRequest(tx, requestId);
    if (r === null) return;
    for (const l of lines)
      if (l.qty > 0 && r.lines.some((x) => x.variantId === l.variantId))
        await this.repo.updateLine(tx, requestId, l.variantId, { acceptedQty: { increment: l.qty } });
  }

  /** D-74 CN void: the physical quantity goes back to open on the PO. */
  async revertProcurementReceipt(
    tx: Tx,
    requestId: string,
    lines: readonly { variantId: string; qty: number }[],
  ): Promise<void> {
    const r = await this.repo.lockRequest(tx, requestId);
    if (r === null) return;
    for (const l of lines) {
      const x = r.lines.find((y) => y.variantId === l.variantId);
      if (x !== undefined)
        await this.repo.updateLine(tx, requestId, l.variantId, {
          receivedQty: Math.max(0, x.receivedQty - l.qty),
        });
    }
    const after = await this.repo.request(requestId, tx);
    const got = (after?.lines ?? []).some((l) => l.receivedQty > 0);
    if (r.status === 'PARTIALLY_RECEIVED' || r.status === 'RECEIVED')
      await this.repo.updateRequest(tx, requestId, { status: got ? 'PARTIALLY_RECEIVED' : 'APPROVED' });
  }

  async transfers(
    caller: Caller,
    q: { status?: string; warehouseId?: string; direction?: 'in' | 'out' },
    p: Paging,
  ) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.transfers(caller.access.scope('inventory.view'), {
      ...q,
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const page = toPageResult(rows, { limit: p.limit }, (t) => [t.id]);
    const whs = await this.names(
      page.items.flatMap((t) => [t.sourceWarehouseId, t.destWarehouseId]),
    );
    return { ...page, items: page.items.map((t) => this.transferSummary(t, whs)) };
  }

  async transferView(caller: Caller, id: string) {
    const t = await this.repo.transfer(id);
    if (t === null) throw new NotFoundError('Transfer');
    if (!caller.access.can('inventory.view', t.sourceWarehouseId))
      caller.access.require('inventory.view', t.destWarehouseId);
    const [whs, levels] = await Promise.all([
      this.names([t.sourceWarehouseId, t.destWarehouseId]),
      this.deps.stockService.levelsFor(
        t.destWarehouseId,
        t.lines.map((l) => l.variantId),
      ),
    ]);
    const batches = await this.deps.stockService.batchNos(t.lines.map((l) => l.batchId));
    return {
      ...this.transferSummary(t, whs),
      lines: t.lines.map((l) => ({
        lineNo: l.lineNo,
        variantId: l.variantId,
        sku: levels.get(l.variantId)?.sku ?? null,
        name: levels.get(l.variantId)?.name ?? null,
        batchId: l.batchId,
        batchNo: batches.get(l.batchId) ?? null,
        ownerType: l.ownerType,
        qty: l.qty,
        receivedQty: l.receivedQty,
      })),
    };
  }

  // ── helpers ──

  private transferSummary(
    t: TransferRow,
    whs: Map<string, { id: string; name: string; code: string }>,
  ) {
    return {
      id: t.id,
      trNo: t.trNo,
      restockRequestId: t.restockRequestId,
      source: whs.get(t.sourceWarehouseId) ?? { id: t.sourceWarehouseId, name: null, code: null },
      destination: whs.get(t.destWarehouseId) ?? { id: t.destWarehouseId, name: null, code: null },
      status: t.status,
      dispatchedAt: t.dispatchedAt,
      etaAt: t.etaAt,
      receivedAt: t.receivedAt,
      units: t.lines.reduce((s, l) => s + l.qty, 0),
      receivedUnits: t.lines.reduce((s, l) => s + l.receivedQty, 0),
    };
  }

  private summaryView(r: RequestRow, whs: Map<string, { id: string; name: string; code: string }>) {
    return {
      id: r.id,
      requestNo: r.requestNo,
      type: r.type,
      typeLabel: r.type === 'PROCUREMENT' ? 'Procurement' : 'Warehouse transfer',
      destination: whs.get(r.destWarehouseId) ?? { id: r.destWarehouseId, name: null, code: null },
      source:
        r.sourceWarehouseId === null
          ? null
          : (whs.get(r.sourceWarehouseId) ?? { id: r.sourceWarehouseId, name: null, code: null }),
      requiredBy: ymd(r.requiredBy),
      periodMonth: ymd(r.periodMonth)?.slice(0, 7) ?? null,
      status: r.status,
      statusLabel: STATUS_LABEL[r.status] ?? r.status,
      products: r.lines.length,
      requestedPacks: r.lines.reduce((s, l) => s + l.requestedQty, 0),
      poNo: r.poNo,
      ...this.money(r),
      createdAt: r.createdAt,
    };
  }

  /** Stored PO totals once approved; before that the subtotal of the priced request (GST unknown). */
  private money(r: RequestRow) {
    if (r.poNo !== null)
      return {
        subtotal: r.subtotal?.toFixed(2) ?? null,
        taxTotal: r.taxTotal?.toFixed(2) ?? null,
        total: r.total?.toFixed(2) ?? null,
      };
    const ps = r.lines.map((l) => paise(l.unitPrice));
    const sub =
      r.type !== 'PROCUREMENT' || ps.some((p) => p === null)
        ? null
        : r.lines.reduce((s, l, i) => s + (ps[i] ?? 0) * (l.approvedQty ?? l.requestedQty), 0);
    return { subtotal: rupees(sub), taxTotal: null, total: null };
  }

  private async names(ids: readonly (string | null)[]) {
    const rows = await this.deps.warehousesService.findMany([
      ...new Set(ids.filter((x): x is string => x !== null)),
    ]);
    return new Map(rows.map((w) => [w.id, { id: w.id, name: w.name, code: w.code }]));
  }

  private assertShape(r: {
    type: string;
    sourceWarehouseId?: string | null;
    destWarehouseId: string;
    vendorId?: string | null;
    lines: { variantId: string; unitPrice?: number | null }[];
  }) {
    if (r.type === 'TRANSFER' && r.lines.some((l) => (l.unitPrice ?? null) !== null))
      throw new ValidationError([{ path: 'body.lines.unitPrice', message: 'is for procurement requests only' }]);
    if (r.type === 'TRANSFER' && (r.sourceWarehouseId ?? null) === null)
      throw new ValidationError([
        { path: 'body.sourceWarehouseId', message: 'choose the source warehouse' },
      ]);
    if (r.type === 'TRANSFER' && r.sourceWarehouseId === r.destWarehouseId)
      throw new ValidationError([
        { path: 'body.sourceWarehouseId', message: 'must differ from the destination' },
      ]);
    if (r.type === 'PROCUREMENT' && (r.vendorId ?? null) === null)
      throw new ValidationError([{ path: 'body.vendorId', message: 'choose the vendor' }]);
    if (new Set(r.lines.map((l) => l.variantId)).size !== r.lines.length)
      throw new ValidationError([{ path: 'body.lines', message: 'each product only once' }]);
  }

  private async transition(
    caller: Caller,
    id: string,
    key: string,
    from: readonly string[],
    to: RequestRow['status'],
    action: string,
    data: Record<string, unknown>,
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.mustLock(tx, caller, id, key);
      if (!from.includes(r.status))
        throw this.state(`The request is ${STATUS_LABEL[r.status] ?? r.status}`);
      await this.repo.updateRequest(tx, id, { status: to, ...data });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action,
        targetType: 'restock_request',
        targetId: id,
      });
    });
    return this.view(caller, id);
  }

  private async mustLock(tx: Tx, caller: Caller, id: string, key: string) {
    const r = await this.repo.lockRequest(tx, id);
    if (r === null) throw new NotFoundError('Restock request');
    caller.access.require(key, r.destWarehouseId);
    return r;
  }

  private state(message: string) {
    return new ConflictError(message, { details: { reason: 'INVALID_STATE' } });
  }
}
