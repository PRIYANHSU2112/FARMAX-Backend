import { isSuperAdmin } from '@farmx/common/auth';
import type { StatsRange } from '@farmx/common/stats';
import { type ApprovalSla, approvalSlaOf } from '@farmx/common/metrics';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';
import { renderDocPdf } from '../../adapters/doc-pdf.js';
import { emitWarehouseEvent } from '../../adapters/events.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, offsetOf, toPageResult } from '../../middleware/paging.js';
import type { OwnerType, StockMove } from '../stock/index.js';
import type { RequestRow, TransferRow } from './restock.repository.js';

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
type Actor = ReturnType<typeof actorOf>;
/** D-79 P6: vendor-visible PO money stays the stored rupee string (2 dp). */
const money = (v: { toString(): string } | null) =>
  v === null ? null : Number(v.toString()).toFixed(2);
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
  priority?: string;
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
  PICKING: 'Picking',
  READY: 'Ready to ship',
  COMPLETED: 'Completed',
};
/** D-77: before the truck leaves (packing, trip planning). */
const PRE_DEPART = new Set<string>(['PICKING', 'READY', 'IN_TRANSIT']);

/**
 * Restock (W4.07 / W4.08, D-57a): procurement or warehouse-transfer requests with maker-checker
 * approval. "Inventory is not updated until approved stock is received": procurement lands via
 * the stock receipt (CN) API, transfers via dispatch (FEFO, AVAILABLE → IN_TRANSIT) and receive
 * (IN_TRANSIT → QC hold at the destination).
 *
 * D-77: dispatch creates the pick list (status PICKING; units leave AVAILABLE at once so ATP never
 * sells them — RESERVED would count as sellable), scan-out makes it READY, the trip's departure
 * makes it IN_TRANSIT, the receipt creates put-away tasks and drafts a claim for short / damaged.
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
      | 'floorPutaway'
      | 'transferClaims'
      | 'authClient'
      | 'gateShipments'
    >,
  ) {}

  private get repo() {
    return this.deps.restockRepository;
  }

  // ── requests ──

  /** D-74 dashboards: restock requests / POs waiting for approval. */
  /** D-76 #74: restock requests waiting for approval (one working day). */
  approvalSla(caller: Caller, range: StatsRange, holidays?: string): Promise<ApprovalSla> {
    const scope = caller.access.scope('inventory.view');
    return approvalSlaOf(range, (gte, lt) => this.repo.slaRows(scope, gte, lt), holidays);
  }

  async pendingApproval(scope: 'ALL' | readonly string[], warehouseId?: string): Promise<number> {
    return this.repo.pendingApproval(scope, warehouseId);
  }

  /** D-76 K5: last accepted PO rate per `${warehouseId}:${variantId}` (rupees, ex-GST). */
  lastCosts(warehouseIds: readonly string[], variantIds: readonly string[]) {
    return this.repo.lastCosts(warehouseIds, variantIds);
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
      vendorId === undefined
        ? new Map<string, never>()
        : this.repo.lastPrices(vendorId, variantIds),
    ]);
    return variantIds.map((variantId) => {
      const l = levels.get(variantId);
      const p = last.get(variantId);
      return {
        lastPrice:
          p === undefined
            ? null
            : {
                unitPrice: p.unitPrice.toFixed(2),
                poNo: p.poNo,
                at: p.poIssuedAt?.toISOString() ?? null,
              },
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

  /**
   * `opts` (D-77 W21.08 engine): create straight into PENDING_APPROVAL and run `inTx` in the
   * same transaction (the suggestion is claimed there, so a race creates no second request).
   */
  async create(
    caller: Caller,
    input: RequestInput,
    opts: { submit?: boolean; inTx?: (tx: Tx, id: string) => Promise<void> } = {},
  ) {
    await this.deps.warehousesService.requireVisible(
      caller,
      input.destWarehouseId,
      'inventory.restock_request',
    );
    const id = await this.insert(actorOf(caller), input, opts);
    return this.view(caller, id);
  }

  /**
   * D-79 P6: PO draft (PROCUREMENT, DRAFT) from a vendor quotation FarmX accepted (service token).
   * Idempotent on sourceRef: a retry returns the same PO. The accepting staff user is the maker,
   * so another person must submit-approve it (SoD in decide).
   */
  async createFromSource(
    input: RequestInput,
    sourceRef: string,
    userId: string,
    requestId: string,
  ) {
    const [w] = await this.deps.warehousesService.findMany([input.destWarehouseId]);
    if (w === undefined)
      throw new ValidationError([{ path: 'body.destWarehouseId', message: 'unknown warehouse' }]);
    let r = await this.repo.requestBySource(sourceRef);
    if (r === null) {
      try {
        await this.insert(
          { userId, ip: null, requestId },
          { ...input, type: 'PROCUREMENT' },
          { sourceRef },
        );
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
      r = await this.repo.requestBySource(sourceRef);
    }
    if (r === null) throw new NotFoundError('Restock request');
    return this.vendorPo(input.vendorId ?? '', r.id);
  }

  private async insert(
    actor: Actor,
    input: RequestInput,
    opts: { submit?: boolean; inTx?: (tx: Tx, id: string) => Promise<void>; sourceRef?: string },
  ): Promise<string> {
    this.assertShape(input);
    await this.deps.stockService.ensureVariants(input.lines.map((l) => l.variantId));
    const levels = await this.deps.stockService.levelsFor(
      input.destWarehouseId,
      input.lines.map((l) => l.variantId),
    );
    return this.deps.runInTransaction(async (tx) => {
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
        priority: input.priority ?? 'NORMAL',
        createdBy: actor.userId,
        sourceRef: opts.sourceRef ?? null,
        ...(opts.submit === true
          ? {
              status: 'PENDING_APPROVAL' as const,
              submittedAt: new Date(),
              submittedBy: actor.userId,
            }
          : {}),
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
      await this.deps.auditService.record(tx, actor, {
        action: 'restock.created',
        targetType: 'restock_request',
        targetId: r.id,
        after: {
          requestNo,
          type: input.type,
          lines: input.lines.length,
          sourceRef: opts.sourceRef ?? null,
        },
      });
      await opts.inTx?.(tx, r.id);
      return r.id;
    });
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
        ...(input.priority === undefined ? {} : { priority: input.priority }),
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
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.mustLock(tx, caller, id, 'inventory.restock_request');
      if (!['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(r.status))
        throw this.state(`The request is ${STATUS_LABEL[r.status] ?? r.status}`);
      // D-79 P6: a PO with goods on the way (ASN / shipment open) is short-closed, never cancelled.
      if (r.type === 'PROCUREMENT' && r.status === 'APPROVED') {
        const open = await this.deps.gateShipments.poRemaining(tx, r);
        if ([...open.values()].some((l) => l.openOnGate > 0 || l.received > 0))
          throw new ConflictError('Goods are already on the way: short-close the PO instead', {
            details: { reason: 'PO_HAS_DISPATCH' },
          });
      }
      await this.repo.updateRequest(tx, id, { status: 'CANCELLED', decisionNote: note });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'restock.cancelled',
        targetType: 'restock_request',
        targetId: id,
        before: { status: r.status },
        after: { status: 'CANCELLED' },
        reason: note,
      });
      await this.vendorPoEvent(tx, r, 'CANCELLED', 'CANCELLED', note, caller.requestId);
    });
    return this.view(caller, id);
  }

  /** D-79 P6: the approver sends a PO back to its maker (PENDING_APPROVAL → DRAFT, note, SoD). */
  async sendBack(caller: Caller, id: string, note: string) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lockRequest(tx, id);
      if (r === null) throw new NotFoundError('Restock request');
      if (!caller.access.isGlobal('inventory.restock_approve')) throw new ForbiddenError();
      if (r.status !== 'PENDING_APPROVAL')
        throw this.state(`The request is ${STATUS_LABEL[r.status] ?? r.status}`);
      if (
        !isSuperAdmin(caller) &&
        (r.createdBy === caller.userId || r.submittedBy === caller.userId)
      )
        throw new ForbiddenError('Another person must review this request (segregation of duties)');
      await this.repo.updateRequest(tx, id, {
        status: 'DRAFT',
        submittedAt: null,
        submittedBy: null,
        decisionNote: note,
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'restock.sent_back',
        targetType: 'restock_request',
        targetId: id,
        before: { status: r.status },
        after: { status: 'DRAFT' },
        reason: note,
      });
      await this.vendorPoEvent(tx, r, 'SENT_BACK', 'DRAFT', note, caller.requestId);
    });
    return this.view(caller, id);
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
      if (
        !isSuperAdmin(caller) &&
        (r.createdBy === caller.userId || r.submittedBy === caller.userId)
      )
        throw new ForbiddenError(
          'Another person must approve this request (segregation of duties)',
        );
      const procurement = r.type === 'PROCUREMENT';
      if (
        !procurement &&
        input.lines?.some((l) => l.unitPrice !== undefined && l.unitPrice !== null)
      )
        throw new ValidationError([
          { path: 'body.lines.unitPrice', message: 'is for procurement requests only' },
        ]);
      const facts = new Map(
        (await this.deps.stockService.projection(r.lines.map((l) => l.variantId))).map((v) => [
          v.variantId,
          v,
        ]),
      );
      // D-74 decision 3/4: tier from the matrix on the approved size; an approved PROCUREMENT request is the PO.
      const lines = r.lines.map((l) => {
        const set = input.lines?.find((x) => x.variantId === l.variantId);
        const qty = set?.approvedQty ?? l.requestedQty;
        const price = set?.unitPrice === undefined ? paise(l.unitPrice) : paise(set.unitPrice);
        const f = facts.get(l.variantId);
        const gst = f?.gstRate === null || f?.gstRate === undefined ? null : Number(f.gstRate);
        const total = price === null ? null : price * qty;
        return {
          l,
          qty,
          price,
          gst,
          hsn: f?.hsnCode ?? null,
          total,
          tax: total === null ? null : Math.round((total * (gst ?? 0)) / 100),
          valueP: price ?? paise(f?.sellingPrice ?? f?.mrp),
        };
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
              ? {
                  unitPrice: rupees(x.price),
                  gstRate: x.gst,
                  hsnCode: x.hsn,
                  lineTotal: rupees(x.total),
                }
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
      await this.vendorPoEvent(
        tx,
        r,
        approve ? 'APPROVED' : 'REJECTED',
        approve ? 'APPROVED' : 'REJECTED',
        input.note ?? null,
        caller.requestId,
        po?.poNo ?? null,
      );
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
        throw this.state(
          `Only an open PO can be closed (it is ${STATUS_LABEL[r.status] ?? r.status})`,
        );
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
      await this.vendorPoEvent(tx, r, 'CLOSED', 'CLOSED', reason, caller.requestId);
    });
    return this.view(caller, id);
  }

  /** D-74 §10: PO PDF (approved PROCUREMENT requests only). */
  async poPdf(caller: Caller, id: string) {
    const v = await this.view(caller, id);
    const r = await this.repo.request(id);
    if (r?.poNo === null || r?.poNo === undefined)
      throw this.state('No PO has been issued for this request');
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
    q: {
      month?: string;
      status?: string;
      type?: string;
      warehouseId?: string;
      priority?: string;
      mine?: boolean;
      q?: string;
    },
    p: Paging,
  ) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const scope = caller.access.scope('inventory.view');
    const filter = {
      ...(q.month === undefined ? {} : { month: q.month }),
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.type === undefined ? {} : { type: q.type }),
      ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
      ...(q.priority === undefined ? {} : { priority: q.priority }),
      ...(q.q === undefined ? {} : { q: q.q }),
      ...(q.mine === true ? { createdBy: caller.userId } : {}),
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
    const extras = await this.requestExtras(page.items);
    return {
      ...page,
      items: page.items.map((r) => ({ ...this.summaryView(r, whs), ...extras(r) })),
    };
  }

  /** D-78 C32: who raised it and when the goods are expected (transfer ETA; else the PO's required-by date). */
  private async requestExtras(rows: readonly RequestRow[]) {
    const [names, etas] = await Promise.all([
      this.deps.authClient
        .contacts([...new Set(rows.map((r) => r.createdBy))])
        .catch(() => new Map<string, { fullName: string }>()),
      this.repo.etaByRequest(rows.filter((r) => r.type === 'TRANSFER').map((r) => r.id)),
    ]);
    return (r: RequestRow) => ({
      requestedBy: { id: r.createdBy, name: names.get(r.createdBy)?.fullName ?? null },
      expectedAt: etas.get(r.id)?.toISOString() ?? (r.poNo === null ? null : ymd(r.requiredBy)),
    });
  }

  /** D-78 N16: request and PO counts of a plan month (default: this month). */
  async requestKpis(caller: Caller, q: { warehouseId?: string; month?: string }) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const month =
      q.month === undefined ? monthStart(new Date()) : new Date(`${q.month}-01T00:00:00.000Z`);
    const prevMonth = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() - 1, 1));
    const k = await this.repo.requestKpis(
      caller.access.scope('inventory.view'),
      q.warehouseId,
      month,
      prevMonth,
    );
    const n = (v: number | undefined) => v ?? 0;
    const previous = n(k?.previous);
    return {
      month: month.toISOString().slice(0, 7),
      requests: {
        total: n(k?.total),
        draft: n(k?.draft),
        underReview: n(k?.underReview),
        approved: n(k?.approved),
        rejected: n(k?.rejected),
      },
      pos: {
        created: n(k?.created),
        inTransit: n(k?.inTransit),
        received: n(k?.received),
        cancelled: n(k?.cancelled),
      },
      expectedNext7d: n(k?.expectedNext7d),
      pendingValuePaise: paise(k?.pendingValue ?? 0) ?? 0,
      delta: {
        requestsPct:
          previous === 0 ? null : Math.round(((n(k?.total) - previous) / previous) * 1000) / 10,
      },
    };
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
      ...(await this.requestExtras([r]))(r),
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
        ownerType: OwnerType;
        vendorId: string | null;
        qty: number;
        sourcePositionId: string;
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
            sourcePositionId: p.positionId,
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
          status: 'PICKING',
          reason: r.notes,
          origin: (await this.repo.fromSuggestion(tx, id)) ? 'ENGINE' : 'MANUAL',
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
      if (!PRE_DEPART.has(t.status) || t.departedAt !== null)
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
        !PRE_DEPART.has(t.status) ||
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

  /**
   * D-77 W12.05: the trip leaves only with every transfer scanned out (READY), its delivery
   * challan / stock-transfer invoice issued and the e-way bill number entered when required.
   * Transfers dispatched before D-77 (IN_TRANSIT, no scan / document) pass as before.
   */
  async markDeparted(tx: Tx, tripId: string) {
    const rows = await this.repo.forTrip(tripId, tx);
    const locked = await this.repo.lockTransfers(
      tx,
      rows.map((t) => t.id),
    );
    const fresh = locked.filter((t) => t.status !== 'IN_TRANSIT');
    const notReady = fresh.filter((t) => t.status !== 'READY');
    if (notReady.length > 0)
      throw new ConflictError(
        `Scan out ${notReady.map((t) => t.trNo).join(', ')} before the trip leaves`,
        { details: { reason: 'TRANSFER_NOT_READY', trNos: notReady.map((t) => t.trNo) } },
      );
    const docs = new Map(
      (
        await this.repo.issuedDocs(
          tx,
          fresh.map((t) => t.id),
        )
      ).map((d) => [d.transferId, d]),
    );
    const noDoc = fresh.filter((t) => !docs.has(t.id));
    if (noDoc.length > 0)
      throw new ConflictError(
        `Issue the challan / transfer invoice of ${noDoc.map((t) => t.trNo).join(', ')}`,
        { details: { reason: 'TRANSFER_DOCS_REQUIRED', trNos: noDoc.map((t) => t.trNo) } },
      );
    const noEway = fresh.filter((t) => {
      const d = docs.get(t.id);
      return d !== undefined && d.ewayRequired && d.ewayNo === null;
    });
    if (noEway.length > 0)
      throw new ConflictError(
        `Enter the e-way bill number of ${noEway.map((t) => t.trNo).join(', ')}`,
        { details: { reason: 'EWAY_REQUIRED', trNos: noEway.map((t) => t.trNo) } },
      );
    await this.repo.markDeparted(tx, tripId);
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
      lines: {
        lineNo: number;
        receivedQty: number;
        damagedQty?: number;
        binId?: string | null;
      }[];
      notes?: string | null;
      close?: boolean;
      liableParty?: 'CARRIER' | 'SOURCE' | 'DESTINATION';
    },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.repo.lockTransfer(tx, transferId);
      if (t === null) throw new NotFoundError('Transfer');
      caller.access.require('inventory.receive', t.destWarehouseId);
      // D-77: a transfer sent without a FarmX trip is received straight from READY.
      const directReady = t.status === 'READY' && t.tripId === null;
      if (t.status !== 'IN_TRANSIT' && t.status !== 'PARTIALLY_RECEIVED' && !directReady)
        throw this.state(
          t.status === 'PICKING' || t.status === 'READY'
            ? 'The transfer has not left the source yet'
            : 'The transfer is already closed',
        );
      // D-77 W12.06: no lines typed = receive what was scanned in and not received yet.
      const lines: {
        lineNo: number;
        receivedQty: number;
        damagedQty?: number;
        binId?: string | null;
      }[] =
        input.lines.length > 0
          ? input.lines
          : t.lines
              .filter((l) => l.scannedInQty > l.receivedQty)
              .map((l) => ({ lineNo: l.lineNo, receivedQty: l.scannedInQty - l.receivedQty }));
      // D-67: a FarmX app driver hands over first (destination supervisor confirms the drop).
      if (t.appDriverTrip && t.dropCustodyStatus !== 'ACCEPTED')
        throw new ConflictError("Confirm the driver's node drop before receiving", {
          details: { reason: 'DROP_CUSTODY_REQUIRED', dropCustodyStatus: t.dropCustodyStatus },
        });
      // Shippers / loggers move to this warehouse (cleaning) with the first receipt.
      if (t.status === 'IN_TRANSIT' || directReady)
        await this.deps.assetsService.receiveTransfer(
          tx,
          { transferId: t.id, toWarehouseId: t.destWarehouseId },
          caller.userId,
        );
      if (lines.length === 0 && input.close !== true)
        throw new ValidationError([
          { path: 'body.lines', message: 'add a received line or close the transfer' },
        ]);
      const moves: StockMove[] = [];
      const receiptLines = [];
      const claim: { lineNo: number; type: 'SHORT' | 'DAMAGED'; qty: number }[] = [];
      for (const r of lines) {
        const line = t.lines.find((l) => l.lineNo === r.lineNo);
        if (line === undefined)
          throw new ValidationError([
            { path: 'body.lines', message: `line ${String(r.lineNo)} is not on this transfer` },
          ]);
        const damaged = r.damagedQty ?? 0;
        const open = line.qty - line.receivedQty - line.claimedQty;
        if (r.receivedQty + damaged > open)
          throw new ValidationError([
            {
              path: 'body.lines',
              message: `line ${String(r.lineNo)}: only ${String(open)} left to receive`,
            },
          ]);
        if (damaged > 0) claim.push({ lineNo: r.lineNo, type: 'DAMAGED', qty: damaged });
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
        // D-77: dock lines get put-away tasks (lines received straight into a bin need none).
        await this.deps.floorPutaway.createForReceipt(tx, receipt.id, 'TRANSFER', caller.userId);
      }
      // D-77 W12.10: closing short / receiving damaged drafts the variance claim (TCL-).
      if (input.close === true) {
        const got = await this.repo.transfer(transferId, tx);
        for (const l of got?.lines ?? []) {
          const dmg = claim.find((c) => c.lineNo === l.lineNo)?.qty ?? 0;
          const short = l.qty - l.receivedQty - l.claimedQty - dmg;
          if (short > 0) claim.push({ lineNo: l.lineNo, type: 'SHORT', qty: short });
        }
      }
      const claimNo =
        claim.length === 0
          ? null
          : await this.deps.transferClaims.draftInTx(tx, caller, t, {
              lines: claim,
              liableParty: input.liableParty ?? 'CARRIER',
              reason: input.notes ?? 'Variance at destination receipt',
              auto: true,
            });
      const after = await this.repo.transfer(transferId, tx);
      const remaining = (after?.lines ?? []).reduce(
        (s, l) => s + (l.qty - l.receivedQty - l.claimedQty),
        0,
      );
      const done = remaining === 0;
      await this.repo.updateTransfer(tx, transferId, {
        status: done ? 'RECEIVED' : 'PARTIALLY_RECEIVED',
        ...(done ? { receivedAt: new Date(), receivedBy: caller.userId } : {}),
      });
      if (t.restockRequestId !== null) {
        for (const r of lines) {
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
        after: { lines, claimNo },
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
        await this.repo.updateLine(tx, requestId, l.variantId, {
          acceptedQty: { increment: l.qty },
        });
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
      await this.repo.updateRequest(tx, requestId, {
        status: got ? 'PARTIALLY_RECEIVED' : 'APPROVED',
      });
  }

  async transfers(
    caller: Caller,
    q: {
      status?: string;
      warehouseId?: string;
      direction?: 'in' | 'out';
      sourceWarehouseId?: string;
      destWarehouseId?: string;
      q?: string;
      from?: string;
      to?: string;
      type?: string;
    },
    p: Paging,
  ) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const after = decodeCursor(p.cursor)?.[0];
    const { from, to, ...rest } = q;
    const rows = await this.repo.transfers(caller.access.scope('inventory.view'), {
      ...rest,
      ...(from === undefined ? {} : { from: new Date(`${from}T00:00:00+05:30`) }),
      ...(to === undefined
        ? {}
        : { to: new Date(Date.parse(`${to}T00:00:00+05:30`) + 86_400_000) }),
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const page = toPageResult(rows, { limit: p.limit }, (t) => [t.id]);
    const whs = await this.names(
      page.items.flatMap((t) => [t.sourceWarehouseId, t.destWarehouseId]),
    );
    const first = new Map(
      (
        await this.deps.stockService.projection(
          page.items.flatMap((t) => (t.lines[0] === undefined ? [] : [t.lines[0].variantId])),
        )
      ).map((v) => [v.variantId, v]),
    );
    return {
      ...page,
      items: page.items.map((t) => {
        const v = t.lines[0] === undefined ? undefined : first.get(t.lines[0].variantId);
        return {
          ...this.transferSummary(t, whs),
          type: t.restockRequestId === null ? t.origin : 'REFILL',
          itemsCount: t.lines.length,
          firstProduct:
            v === undefined
              ? null
              : {
                  variantId: v.variantId,
                  sku: v.sku,
                  name: v.name,
                  moreCount: Math.max(0, t.lines.length - 1),
                },
        };
      }),
    };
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
        vendorId: l.vendorId,
        qty: l.qty,
        receivedQty: l.receivedQty,
        scannedOutQty: l.scannedOutQty,
        scannedInQty: l.scannedInQty,
        shortOutQty: l.shortOutQty,
        claimedQty: l.claimedQty,
        openQty: l.qty - l.receivedQty - l.claimedQty,
      })),
      // FR-WMS-16: consignment stock moving between nodes is a movement, never a sale.
      sorNote: t.lines.some((l) => l.ownerType !== 'FARMX')
        ? 'Vendor-owned stock: a movement between FarmX nodes, not a sale; title stays with the vendor.'
        : null,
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
      statusLabel: STATUS_LABEL[t.status] ?? t.status,
      origin: t.origin,
      reason: t.reason,
      tripId: t.tripId,
      createdAt: t.createdAt,
      dispatchedAt: t.dispatchedAt,
      departedAt: t.departedAt,
      etaAt: t.etaAt,
      receivedAt: t.receivedAt,
      completedAt: t.completedAt,
      cancelledAt: t.cancelledAt,
      cancelReason: t.cancelReason,
      units: t.lines.reduce((s, l) => s + l.qty, 0),
      scannedOutUnits: t.lines.reduce((s, l) => s + l.scannedOutQty, 0),
      scannedInUnits: t.lines.reduce((s, l) => s + l.scannedInQty, 0),
      receivedUnits: t.lines.reduce((s, l) => s + l.receivedQty, 0),
      claimedUnits: t.lines.reduce((s, l) => s + l.claimedQty, 0),
      version: t.version,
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
      priority: r.priority,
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

  /** D-79 P6: a vendor's PO changed → vendor-service tells the vendor (outbox, same tx). */
  private async vendorPoEvent(
    tx: Tx,
    r: RequestRow,
    change: string,
    status: string,
    note: string | null,
    requestId: string,
    poNo: string | null = r.poNo,
  ) {
    if (r.type !== 'PROCUREMENT' || r.vendorId === null) return;
    await emitWarehouseEvent(
      tx,
      'warehouse.vendor_po_changed.v1',
      {
        poId: r.id,
        requestNo: r.requestNo,
        poNo,
        vendorId: r.vendorId,
        status,
        change,
        note,
        at: new Date().toISOString(),
      },
      requestId,
    );
  }

  // ── D-79 P6 vendor reads (service token; vendor-service filters to the caller's vendor) ──

  /** The vendor's POs, newest first: submitted ones, plus drafts made from its quotations. */
  async vendorPos(vendorId: string, q: { limit: number; cursor?: string; status?: string }) {
    const rows = await this.repo.vendorRequests(vendorId, q);
    const more = rows.length > q.limit;
    const page = more ? rows.slice(0, q.limit) : rows;
    const names = await this.names(page.map((r) => r.destWarehouseId));
    return {
      items: page.map((r) => this.vendorRow(r, names.get(r.destWarehouseId) ?? null)),
      nextCursor: more ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /** One PO of the vendor with its lines and SKU facts (404 for another vendor's). */
  async vendorPo(vendorId: string, id: string) {
    const r = await this.repo.request(id);
    if (r?.type !== 'PROCUREMENT' || r.vendorId !== vendorId)
      throw new NotFoundError('Purchase order');
    const [names, facts, people] = await Promise.all([
      this.names([r.destWarehouseId]),
      this.deps.stockService.projection(r.lines.map((l) => l.variantId)),
      this.deps.authClient.contacts(r.decidedBy === null ? [] : [r.decidedBy]),
    ]);
    const f = new Map(facts.map((v) => [v.variantId, v]));
    return {
      ...this.vendorRow(r, names.get(r.destWarehouseId) ?? null),
      approver: r.decidedBy === null ? null : (people.get(r.decidedBy)?.fullName ?? null),
      lines: r.lines.map((l) => {
        const v = f.get(l.variantId);
        return {
          variantId: l.variantId,
          sku: v?.sku ?? null,
          name: v?.name ?? null,
          packLabel: v?.packLabel ?? null,
          temperatureClass: v?.temperatureClass ?? null,
          shelfLifeMonths: v?.shelfLifeMonths ?? null,
          requestedQty: l.requestedQty,
          approvedQty: l.approvedQty,
          receivedQty: l.receivedQty,
          acceptedQty: l.acceptedQty,
          unitPrice: money(l.unitPrice),
          gstRate:
            l.gstRate === null
              ? v?.gstRate === null || v?.gstRate === undefined
                ? null
                : Number(v.gstRate)
              : Number(l.gstRate),
          lineTotal: money(l.lineTotal),
        };
      }),
    };
  }

  private vendorRow(r: RequestRow, warehouse: { id: string; name: string; code: string } | null) {
    return {
      id: r.id,
      requestNo: r.requestNo,
      poNo: r.poNo,
      status: r.status,
      statusLabel: STATUS_LABEL[r.status] ?? r.status,
      warehouse,
      requiredBy: ymd(r.requiredBy),
      createdAt: r.createdAt.toISOString(),
      submittedAt: r.submittedAt?.toISOString() ?? null,
      decidedAt: r.decidedAt?.toISOString() ?? null,
      decisionNote: r.decisionNote,
      closeReason: r.closeReason,
      subtotal: money(r.subtotal),
      taxTotal: money(r.taxTotal),
      total: money(r.total),
      lineCount: r.lines.length,
      orderedUnits: r.lines.reduce((n, l) => n + (l.approvedQty ?? l.requestedQty), 0),
      receivedUnits: r.lines.reduce((n, l) => n + l.receivedQty, 0),
      acceptedUnits: r.lines.reduce((n, l) => n + l.acceptedQty, 0),
    };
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
      throw new ValidationError([
        { path: 'body.lines.unitPrice', message: 'is for procurement requests only' },
      ]);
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
