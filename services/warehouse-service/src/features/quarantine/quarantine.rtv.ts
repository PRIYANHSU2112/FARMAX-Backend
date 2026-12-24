import { isSuperAdmin } from '@farmx/common/auth';
import { AppError, ConflictError, ErrorCode, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { renderDocPdf } from '../../adapters/doc-pdf.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import type { Paging } from '../../middleware/paging.js';
import { decodeCursor, toPageResult } from '../../middleware/paging.js';
import { toPaise } from '../receiving/index.js';
import { isVendorOwned, type StockMove } from '../stock/index.js';
import type { VendorReturnRow } from './quarantine.repository.js';
import type { StockPick } from './quarantine.writeoffs.js';

const actorOf = (c: Pick<Caller, 'userId' | 'ip' | 'requestId'>) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const conflict = (message: string, reason: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });
const rupees = (paise: bigint) => (Number(paise) / 100).toFixed(2);
const LABEL: Record<string, string> = {
  DRAFT: 'Draft',
  APPROVED: 'Approved: ready to dispatch',
  DISPATCHED: 'Dispatched to vendor',
  CLOSED: 'Closed',
  CANCELLED: 'Cancelled',
};
const MANAGE = 'receiving.debit_note_manage';
const APPROVE = 'receiving.debit_note_approve';

/**
 * D-77 W14.10 returns to vendor (RTV-, one vendor). Approval (GLOBAL debit-note approver ≠ maker)
 * issues the papers: a delivery challan for goods the vendor still owns (D-84: they were never
 * bought, so there is nothing to debit), a debit note at cost for FarmX-owned ones. Dispatch takes
 * the stock out (VENDOR_RETURN → DISPATCHED) and needs an e-way bill number above the threshold;
 * close records the vendor's acknowledgement.
 * Lock order: return, then hold (dispositionDone), then stock positions.
 */
export class VendorReturns {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'quarantineRepository'
      | 'quarantineService'
      | 'quarantineWriteOffs'
      | 'stockRepository'
      | 'stockService'
      | 'stockEngine'
      | 'valuationService'
      | 'receivingClaims'
      | 'warehousesService'
      | 'auditService'
      | 'runInTransaction'
      | 'config'
      | 'fulfilmentExceptions'
      | 'ewayBills'
      | 'approvalsService'
    >,
  ) {}

  private get repo() {
    return this.deps.quarantineRepository;
  }

  /** Unit cost per SKU, before any transaction: last PO price, else MRP, else 0 (the debit note re-prices). */
  async costs(warehouseId: string, variantIds: readonly string[]): Promise<Map<string, bigint>> {
    const [po, variants] = await Promise.all([
      this.deps.valuationService.unitCostMap([warehouseId], variantIds),
      this.deps.stockService.projection(variantIds),
    ]);
    const mrp = new Map(variants.map((v) => [v.variantId, v.mrp]));
    return new Map(
      variantIds.map((v) => {
        const r = po.get(`${warehouseId}:${v}`) ?? mrp.get(v)?.toString() ?? '0';
        return [v, BigInt(toPaise(r))];
      }),
    );
  }

  /** In the caller's tx. `vendorId` null = the stock's vendor (refused when the lines mix vendors). */
  async createInTx(
    tx: Tx,
    caller: Pick<Caller, 'userId' | 'ip' | 'requestId'>,
    d: {
      warehouseId: string;
      vendorId: string | null;
      source: string;
      sourceId: string | null;
      reason: string;
      picks: readonly StockPick[];
      costs?: Map<string, bigint>;
    },
  ): Promise<string> {
    const byId = await this.deps.quarantineWriteOffs.lockPicks(tx, d.warehouseId, null, d.picks);
    const positions = [...byId.values()];
    const batches = new Map((await this.deps.stockRepository.batches([...new Set(positions.map((p) => p.batchId))], tx)).map((b) => [b.id, b]));
    const vendors = new Set(positions.map((p) => p.vendorId ?? batches.get(p.batchId)?.vendorId ?? null));
    const vendorId = d.vendorId ?? (vendors.size === 1 ? [...vendors][0] : null) ?? null;
    if (vendorId === null)
      throw conflict(vendors.size > 1 ? 'These units come from different vendors' : 'The vendor of this stock is not known', vendors.size > 1 ? 'MIXED_VENDORS' : 'VENDOR_UNKNOWN');
    const lines = d.picks.map((pk, i) => {
      const p = byId.get(pk.positionId);
      if (p === undefined) throw new Error('pick without position');
      if (p.ownerType === 'LOSS_BOOKED')
        throw conflict('The vendor was paid for these units: they can only be disposed of', 'LOSS_BOOKED', { positionId: p.id });
      return {
        lineNo: i + 1,
        positionId: p.id,
        variantId: p.variantId,
        batchId: p.batchId,
        ownerType: p.ownerType,
        fromStatus: pk.fromStatus,
        qty: pk.qty,
        unitCostPaise: d.costs?.get(p.variantId) ?? 0n,
      };
    });
    const id = uuidv7();
    const rtvNo = await this.deps.stockService.nextDocNo(tx, 'RTV');
    await this.repo.createVendorReturn(tx, {
      id,
      rtvNo,
      warehouseId: d.warehouseId,
      vendorId,
      source: d.source,
      sourceId: d.sourceId,
      reason: d.reason,
      qty: lines.reduce((s, l) => s + l.qty, 0),
      valuePaise: lines.reduce((s, l) => s + l.unitCostPaise * BigInt(l.qty), 0n),
      createdBy: caller.userId,
      lines: { create: lines },
    });
    await this.deps.auditService.record(tx, actorOf(caller), {
      action: 'vendor_return.created',
      targetType: 'vendor_return',
      targetId: id,
      after: { rtvNo, vendorId, source: d.source, qty: lines.reduce((s, l) => s + l.qty, 0) },
      reason: d.reason,
    });
    return id;
  }

  /** W14.05 / W19.06: return expired or damaged stock of a batch (no hold). */
  async create(
    caller: Caller,
    input: {
      warehouseId: string;
      batchId: string;
      fromStatus: 'EXPIRED' | 'DAMAGED';
      binId?: string | null;
      qty?: number;
      reason: string;
      vendorId?: string;
    },
  ) {
    await this.deps.warehousesService.requireVisible(caller, input.warehouseId, MANAGE);
    const batch = await this.deps.stockRepository.batch(input.batchId);
    if (batch === null) throw new NotFoundError('Batch');
    const costs = await this.costs(input.warehouseId, [batch.variantId]);
    const id = await this.deps.runInTransaction(async (tx) => {
      const picks = await this.deps.quarantineWriteOffs.freePicks(tx, input, true);
      return this.createInTx(tx, caller, {
        warehouseId: input.warehouseId,
        vendorId: input.vendorId ?? null,
        source: input.fromStatus === 'EXPIRED' ? 'EXPIRY' : 'DAMAGE',
        sourceId: null,
        reason: input.reason,
        picks,
        costs,
      });
    });
    return this.get(caller, id);
  }

  async approve(caller: Caller, id: string, input: { expectedVersion: number; note?: string | null }) {
    if (!caller.access.isGlobal(APPROVE)) throw new ForbiddenError(`Needs a debit-note approver (${APPROVE})`);
    await this.step(caller, id, input.expectedVersion, ['DRAFT'], null, async (tx, r) => {
      // Level 2: a second person only from DEBIT_NOTE tier 2 up (the RTV raises a debit note).
      const { tier } = await this.deps.approvalsService.evaluate(
        'DEBIT_NOTE',
        { units: r.lines.reduce((s, l) => s + l.qty, 0), pct: null, value: Number(r.valuePaise) / 100 },
        tx,
      );
      if (tier >= 2 && r.createdBy === caller.userId && !isSuperAdmin(caller))
        throw new ForbiddenError('The maker of the return cannot approve one of this size', { details: { reason: 'SOD_VIOLATION' } });
      const bought: typeof r.lines = [];
      for (const l of r.lines) {
        // Drafted before D-84: the line has no owner yet.
        const owner = l.ownerType ?? (await this.deps.stockRepository.position(l.positionId, tx))?.ownerType ?? 'FARMX';
        if (!isVendorOwned(owner)) bought.push(l);
      }
      const now = new Date();
      const challan =
        bought.length === r.lines.length ? {} : { challanNo: await this.deps.stockService.nextDocNo(tx, 'RDC'), challanAt: now };
      const perSku = new Map<string, { qty: number; paise: bigint }>();
      for (const l of bought) {
        const x = perSku.get(l.variantId) ?? { qty: 0, paise: l.unitCostPaise };
        perSku.set(l.variantId, { qty: x.qty + l.qty, paise: x.paise });
      }
      const debitNoteId =
        bought.length === 0
          ? null
          : await this.deps.receivingClaims.createDn(tx, caller, {
              warehouseId: r.warehouseId,
              vendorId: r.vendorId,
              reason: `Return to vendor ${r.rtvNo}: ${r.reason}`.slice(0, 500),
              lines: [...perSku].map(([variantId, x]) => ({
                kind: 'ITEM' as const,
                variantId,
                qty: x.qty,
                ...(x.paise > 0n ? { rate: Number(x.paise) / 100 } : {}),
              })),
            });
      await this.repo.updateVendorReturn(tx, id, { status: 'APPROVED', approvedBy: caller.userId, approvedAt: now, debitNoteId, ...challan });
      return 'vendor_return.approved';
    }, input.note ?? null);
    return this.get(caller, id);
  }

  async dispatch(caller: Caller, id: string, input: { expectedVersion: number; ewayNo?: string | null }) {
    await this.step(caller, id, input.expectedVersion, ['APPROVED'], MANAGE, async (tx, r) => {
      if (r.valuePaise > BigInt(this.deps.config.EWAY_BILL_THRESHOLD_PAISE) && (input.ewayNo ?? null) === null)
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Enter the e-way bill number: the value is above the e-way threshold', 422, {
          details: { reason: 'EWAY_REQUIRED' },
        });
      await this.deps.fulfilmentExceptions.assertNoComplianceFlag('VENDOR_RETURN', r.id, tx);
      // Hold before stock positions (same order as a hold disposition).
      await this.deps.quarantineService.dispositionDone(tx, id, 'RTV', caller.userId);
      await this.deps.stockEngine.apply(
        tx,
        r.lines.map(
          (l) =>
            ({
              type: 'VENDOR_RETURN',
              from: l.fromStatus as StockMove['from'],
              to: 'DISPATCHED',
              qty: l.qty,
              source: { id: l.positionId },
            }) satisfies StockMove,
        ),
        {
          commandId: uuidv7(),
          kind: 'VENDOR_RETURN',
          refType: 'VENDOR_RETURN',
          refId: r.id,
          refNo: r.rtvNo,
          reason: `${r.rtvNo}: ${r.reason}`,
          actorUserId: caller.userId,
          requestId: caller.requestId,
          enforce: 'system',
        },
      );
      await this.repo.updateVendorReturn(tx, id, {
        status: 'DISPATCHED',
        dispatchedBy: caller.userId,
        dispatchedAt: new Date(),
        ewayNo: input.ewayNo ?? null,
      });
      if (input.ewayNo != null)
        await this.deps.ewayBills.recordInTx(tx, caller.userId, {
          subjectType: 'RTV',
          subjectId: r.id,
          subjectNo: r.rtvNo,
          warehouseId: r.warehouseId,
          ewbNo: input.ewayNo,
          valuePaise: r.valuePaise,
        });
      return 'vendor_return.dispatched';
    });
    return this.get(caller, id);
  }

  async close(caller: Caller, id: string, input: { expectedVersion: number; vendorRef: string; note?: string | null }) {
    await this.step(caller, id, input.expectedVersion, ['DISPATCHED'], MANAGE, async (tx) => {
      await this.repo.updateVendorReturn(tx, id, {
        status: 'CLOSED',
        vendorRef: input.vendorRef,
        closeNote: input.note ?? null,
        closedBy: caller.userId,
        closedAt: new Date(),
      });
      return 'vendor_return.closed';
    }, input.note ?? null);
    return this.get(caller, id);
  }

  /** Before dispatch only; an approved return's debit note must be cancelled first. */
  async cancel(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    await this.step(caller, id, input.expectedVersion, ['DRAFT', 'APPROVED'], MANAGE, async (tx, r) => {
      if (r.debitNoteId !== null) {
        const dn = await tx.wmsDebitNote.findUnique({ where: { id: r.debitNoteId }, select: { dnNo: true, status: true } });
        if (dn !== null && dn.status !== 'CANCELLED')
          throw conflict(`Cancel debit note ${dn.dnNo} first`, 'DEBIT_NOTE_OPEN', { debitNoteId: r.debitNoteId });
      }
      await this.repo.updateVendorReturn(tx, id, {
        status: 'CANCELLED',
        cancelledBy: caller.userId,
        cancelledAt: new Date(),
        cancelReason: input.reason,
      });
      await this.deps.quarantineService.dispositionDone(tx, id, null, caller.userId);
      return 'vendor_return.cancelled';
    }, input.reason);
    return this.get(caller, id);
  }

  async get(caller: Caller, id: string) {
    const r = await this.visible(caller, id);
    const history = await this.deps.auditService.forTargets([id], null, 100);
    return { ...this.view(r), timeline: history };
  }

  async list(caller: Caller, q: { warehouseId?: string; status?: string; vendorId?: string; source?: string }, p: Paging) {
    if (q.warehouseId !== undefined) caller.access.require('quality.view', q.warehouseId);
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.vendorReturns(caller.access.scope('quality.view'), {
      ...q,
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const page = toPageResult(rows, { limit: p.limit }, (r) => [r.id]);
    return { ...page, items: page.items.map((r) => this.view(r)) };
  }

  async pdf(caller: Caller, id: string) {
    const r = await this.visible(caller, id);
    const [[wh], [vendor], variants, batches] = await Promise.all([
      this.deps.warehousesService.findMany([r.warehouseId]),
      this.deps.stockService.vendorFacts([r.vendorId]),
      this.deps.stockService.projection([...new Set(r.lines.map((l) => l.variantId))]),
      this.deps.stockRepository.batches([...new Set(r.lines.map((l) => l.batchId))]),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const b = new Map(batches.map((x) => [x.id, x]));
    return {
      fileName: `${r.rtvNo}.pdf`,
      body: await renderDocPdf({
        kicker: r.challanNo === null ? 'Return to vendor' : 'Delivery challan: goods returned to the vendor',
        title: r.challanNo ?? r.rtvNo,
        subtitle: `${r.challanNo === null ? '' : `Return ${r.rtvNo} · `}${LABEL[r.status] ?? r.status}`,
        facts: [
          ['From', `${wh?.name ?? '—'} · GSTIN ${wh?.gstin ?? '—'}`],
          ['To', `${vendor?.name ?? r.vendorId} · GSTIN ${vendor?.gstin ?? '—'}`],
          ['Date', (r.challanAt ?? r.createdAt).toISOString().slice(0, 10)],
          ['E-way bill', r.ewayNo],
          ['Reason', r.reason],
        ],
        columns: [
          { label: 'SKU', width: 75 },
          { label: 'Item', width: 150 },
          { label: 'HSN', width: 55 },
          { label: 'Batch', width: 75 },
          { label: 'Owner', width: 50 },
          { label: 'Qty', width: 40, align: 'right' },
          { label: 'Value Rs', width: 70, align: 'right' },
        ],
        rows: r.lines.map((l) => [
          v.get(l.variantId)?.sku ?? '—',
          v.get(l.variantId)?.name ?? '—',
          v.get(l.variantId)?.hsnCode ?? '—',
          b.get(l.batchId)?.batchNo ?? '—',
          isVendorOwned(l.ownerType ?? 'FARMX') ? 'Vendor' : 'FarmX',
          String(l.qty),
          rupees(l.unitCostPaise * BigInt(l.qty)),
        ]),
        totals: [['Total Rs', rupees(r.valuePaise)]],
        ...(r.challanNo === null
          ? {}
          : { footer: "The vendor's own unsold or rejected goods (sale or return) going back; not a supply. The value is for transport only." }),
        at: new Date(),
      }),
    };
  }

  private async visible(caller: Caller, id: string): Promise<VendorReturnRow> {
    const r = await this.repo.vendorReturn(id);
    if (r === null || !caller.access.can('quality.view', r.warehouseId)) throw new NotFoundError('Return to vendor');
    return r;
  }

  private async step(
    caller: Caller,
    id: string,
    expectedVersion: number,
    from: readonly string[],
    key: string | null,
    run: (tx: Tx, r: VendorReturnRow) => Promise<string>,
    reason: string | null = null,
  ) {
    const pre = await this.visible(caller, id);
    if (key !== null) caller.access.require(key, pre.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lockVendorReturn(tx, id);
      if (r === null) throw new NotFoundError('Return to vendor');
      if (!from.includes(r.status)) throw conflict(`The return is ${LABEL[r.status] ?? r.status}`, 'INVALID_STATE');
      if (r.version !== expectedVersion)
        throw conflict('The return changed meanwhile; reload', 'VERSION_CONFLICT', { currentVersion: r.version });
      const action = await run(tx, r);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action,
        targetType: 'vendor_return',
        targetId: id,
        after: { rtvNo: r.rtvNo },
        reason,
      });
    });
  }

  private view(r: VendorReturnRow) {
    return {
      id: r.id,
      rtvNo: r.rtvNo,
      warehouseId: r.warehouseId,
      vendorId: r.vendorId,
      source: r.source,
      sourceId: r.sourceId,
      reason: r.reason,
      status: r.status,
      statusLabel: LABEL[r.status] ?? r.status,
      qty: r.qty,
      valuePaise: Number(r.valuePaise),
      ewayRequired: r.valuePaise > BigInt(this.deps.config.EWAY_BILL_THRESHOLD_PAISE),
      ewayNo: r.ewayNo,
      debitNoteId: r.debitNoteId,
      challanNo: r.challanNo,
      challanAt: r.challanAt,
      vendorRef: r.vendorRef,
      createdBy: r.createdBy,
      createdAt: r.createdAt,
      approvedBy: r.approvedBy,
      approvedAt: r.approvedAt,
      dispatchedAt: r.dispatchedAt,
      closedAt: r.closedAt,
      cancelReason: r.cancelReason,
      version: r.version,
      lines: r.lines.map((l) => ({
        lineNo: l.lineNo,
        positionId: l.positionId,
        variantId: l.variantId,
        batchId: l.batchId,
        ownerType: l.ownerType,
        fromStatus: l.fromStatus,
        qty: l.qty,
        unitCostPaise: Number(l.unitCostPaise),
      })),
    };
  }
}
