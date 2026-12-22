import { isSuperAdmin } from '@farmx/common/auth';
import { AppError, ConflictError, ErrorCode, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import type { Paging } from '../../middleware/paging.js';
import { decodeCursor, toPageResult } from '../../middleware/paging.js';
import { toPaise } from '../receiving/index.js';
import { COLUMN, type StockMove } from '../stock/index.js';
import type { WriteOffRow } from './quarantine.repository.js';
import { borneBy, spread, type WriteOffReason } from './quarantine.rules.js';

export type PickStatus = 'QUARANTINED' | 'EXPIRED' | 'DAMAGED';
export interface StockPick {
  positionId: string;
  qty: number;
  fromStatus: PickStatus;
}
export interface UnitCost {
  unitCostPaise: bigint;
  basis: 'WAC' | 'PO_PRICE' | 'MANUAL';
}

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const conflict = (message: string, reason: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });
const sod = (message: string) => new ForbiddenError(message, { details: { reason: 'SOD_VIOLATION' } });
const SOURCE_OF: Record<'EXPIRED' | 'DAMAGED', string> = { EXPIRED: 'EXPIRY', DAMAGED: 'DAMAGE' };
const LABEL: Record<string, string> = {
  DRAFT: 'Draft',
  PENDING_QA: 'Waiting for QA',
  PENDING_FINANCE: 'Waiting for Finance',
  APPROVED: 'Approved: upload the destruction certificate',
  POSTED: 'Posted',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
};

/**
 * D-77 W14.09 write-offs (WO-). Maker → QA (GLOBAL quality.deviation_close) → Finance (WRITE_OFF
 * tier, GLOBAL) → destruction certificate posts it (stock → WRITTEN_OFF). Maker ≠ QA ≠ Finance.
 * Who pays is per line from the reason (Decision 10); vendor-borne lines raise a vendor charge.
 * Lock order: write-off, then hold (dispositionDone), then stock positions.
 */
export class QuarantineWriteOffs {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'quarantineRepository'
      | 'quarantineService'
      | 'stockRepository'
      | 'stockService'
      | 'stockEngine'
      | 'valuationService'
      | 'titleEvents'
      | 'approvalsService'
      | 'warehousesService'
      | 'mediaClient'
      | 'auditService'
      | 'runInTransaction'
    >,
  ) {}

  private get repo() {
    return this.deps.quarantineRepository;
  }

  /**
   * Unit cost, read before any transaction: the one valuation cost (latest WAC, else last PO price;
   * to valuation), else the hand-entered one (flagged), else 422 COST_REQUIRED.
   */
  async unitCost(warehouseId: string, variantId: string, manualPaise?: number): Promise<UnitCost> {
    const c = (await this.deps.valuationService.unitCosts([warehouseId], [variantId])).get(`${warehouseId}:${variantId}`);
    if (c !== undefined) return { unitCostPaise: BigInt(toPaise(c.rupees)), basis: c.basis };
    if (manualPaise === undefined)
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'No purchase price for this SKU here: enter the unit cost', 422, {
        details: { reason: 'COST_REQUIRED' },
      });
    return { unitCostPaise: BigInt(manualPaise), basis: 'MANUAL' };
  }

  /**
   * Free units of a batch in one status (positions locked; minus open write-offs / returns),
   * spread largest first. 409 INSUFFICIENT_STOCK when fewer than `qty` are free.
   */
  async freePicks(
    tx: Tx,
    f: { warehouseId: string; batchId: string; binId?: string | null; fromStatus: PickStatus; qty?: number },
  ): Promise<StockPick[]> {
    const col = COLUMN[f.fromStatus];
    const positions = await this.deps.stockRepository.lockBatchPositions(tx, f.warehouseId, f.batchId, f.binId);
    const claimed = await this.repo.claimed(tx, positions.map((p) => p.id));
    const rows = positions
      .map((p) => ({ id: p.id, have: p[col] - (claimed.get(p.id) ?? 0) }))
      .filter((r) => r.have > 0)
      .sort((a, b) => b.have - a.have);
    const free = rows.reduce((s, r) => s + r.have, 0);
    const want = f.qty ?? free;
    const picks = want > 0 && want <= free ? spread(rows, want) : [];
    if (picks.length === 0)
      throw conflict(`Only ${String(free)} ${f.fromStatus.toLowerCase()} units are free in this batch here`, 'INSUFFICIENT_STOCK', {
        available: free,
      });
    return picks.map((p) => ({ positionId: p.row.id, qty: p.qty, fromStatus: f.fromStatus }));
  }

  /** Positions of the picks, locked, each with enough free units (shared with returns to vendor). */
  async lockPicks(tx: Tx, warehouseId: string, batchId: string | null, picks: readonly StockPick[]) {
    const positions = await this.deps.stockRepository.lockPositions(tx, picks.map((p) => p.positionId));
    const byId = new Map(positions.map((p) => [p.id, p]));
    const claimed = await this.repo.claimed(tx, [...byId.keys()]);
    for (const pk of picks) {
      const p = byId.get(pk.positionId);
      if (p?.warehouseId !== warehouseId || (batchId !== null && p.batchId !== batchId))
        throw conflict('Stock position not in this warehouse / batch', 'POSITION_MISMATCH', { positionId: pk.positionId });
      const used = claimed.get(p.id) ?? 0;
      if (p[COLUMN[pk.fromStatus]] - used < pk.qty)
        throw conflict('These units are already on another write-off or return', 'ALREADY_CLAIMED', { positionId: p.id });
      claimed.set(p.id, used + pk.qty);
    }
    return byId;
  }

  /** In the caller's tx (hold disposition, expiry / damage disposal). Returns the write-off id. */
  async createInTx(
    tx: Tx,
    caller: Caller,
    d: {
      warehouseId: string;
      batchId: string;
      variantId: string;
      source: string;
      sourceId: string | null;
      reasonCode: string;
      reason: string;
      picks: readonly StockPick[];
      cost: UnitCost;
      evidenceKeys: string[];
    },
  ): Promise<string> {
    const byId = await this.lockPicks(tx, d.warehouseId, d.batchId, d.picks);
    const lines = d.picks.map((pk, i) => {
      const p = byId.get(pk.positionId);
      if (p === undefined) throw new Error('pick without position');
      const valuePaise = d.cost.unitCostPaise * BigInt(pk.qty);
      return {
        lineNo: i + 1,
        positionId: p.id,
        fromStatus: pk.fromStatus,
        ownerType: p.ownerType,
        vendorId: p.vendorId,
        qty: pk.qty,
        unitCostPaise: d.cost.unitCostPaise,
        costBasis: d.cost.basis,
        valuePaise,
        borneBy: borneBy(d.reasonCode as WriteOffReason, p.ownerType),
      };
    });
    const id = uuidv7();
    const woNo = await this.deps.stockService.nextDocNo(tx, 'WO');
    await this.repo.createWriteOff(tx, {
      id,
      woNo,
      warehouseId: d.warehouseId,
      variantId: d.variantId,
      batchId: d.batchId,
      source: d.source,
      sourceId: d.sourceId,
      reasonCode: d.reasonCode,
      reason: d.reason,
      qty: lines.reduce((s, l) => s + l.qty, 0),
      valuePaise: lines.reduce((s, l) => s + l.valuePaise, 0n),
      vendorBornePaise: lines.filter((l) => l.borneBy === 'VENDOR').reduce((s, l) => s + l.valuePaise, 0n),
      manualCost: d.cost.basis === 'MANUAL',
      evidenceKeys: d.evidenceKeys,
      createdBy: caller.userId,
      lines: { create: lines },
    });
    await this.deps.auditService.record(tx, actorOf(caller), {
      action: 'write_off.created',
      targetType: 'write_off',
      targetId: id,
      after: { woNo, source: d.source, reasonCode: d.reasonCode, qty: lines.reduce((s, l) => s + l.qty, 0) },
      reason: d.reason,
    });
    return id;
  }

  /** W14.05: dispose expired / damaged stock of a batch (no hold). */
  async create(
    caller: Caller,
    input: {
      warehouseId: string;
      batchId: string;
      fromStatus: 'EXPIRED' | 'DAMAGED';
      binId?: string | null;
      qty?: number;
      reasonCode: string;
      reason: string;
      unitCostPaise?: number;
      evidenceKeys?: string[];
    },
  ) {
    await this.deps.warehousesService.requireVisible(caller, input.warehouseId, 'quality.hold_create');
    const batch = await this.deps.stockRepository.batch(input.batchId);
    if (batch === null) throw new NotFoundError('Batch');
    const cost = await this.unitCost(input.warehouseId, batch.variantId, input.unitCostPaise);
    const id = await this.deps.runInTransaction(async (tx) => {
      const picks = await this.freePicks(tx, input);
      return this.createInTx(tx, caller, {
        warehouseId: input.warehouseId,
        batchId: batch.id,
        variantId: batch.variantId,
        source: SOURCE_OF[input.fromStatus],
        sourceId: null,
        reasonCode: input.reasonCode,
        reason: input.reason,
        picks,
        cost,
        evidenceKeys: input.evidenceKeys ?? [],
      });
    });
    return this.get(caller, id);
  }

  async submit(caller: Caller, id: string, input: { expectedVersion: number }) {
    const pre = await this.visible(caller, id);
    caller.access.require('quality.hold_create', pre.warehouseId);
    const tier = await this.deps.approvalsService.evaluate('WRITE_OFF', {
      units: pre.qty,
      pct: null,
      value: Number(pre.valuePaise) / 100,
    });
    await this.step(caller, id, input.expectedVersion, ['DRAFT'], async (tx) => {
      await this.repo.updateWriteOff(tx, id, {
        status: 'PENDING_QA',
        submittedBy: caller.userId,
        submittedAt: new Date(),
        approvalTier: tier.tier,
        requiredPermission: tier.permission,
      });
      return 'write_off.submitted';
    });
    return this.get(caller, id);
  }

  async qaApprove(caller: Caller, id: string, input: { expectedVersion: number; note?: string | null }) {
    if (!caller.access.isGlobal('quality.deviation_close')) throw new ForbiddenError('Needs a QA approver (quality.deviation_close)');
    await this.step(caller, id, input.expectedVersion, ['PENDING_QA'], async (tx, w) => {
      if (!isSuperAdmin(caller) && (w.createdBy === caller.userId || w.submittedBy === caller.userId))
        throw sod('The maker of the write-off cannot approve it');
      await this.repo.updateWriteOff(tx, id, { status: 'PENDING_FINANCE', qaBy: caller.userId, qaAt: new Date() });
      return 'write_off.qa_approved';
    }, input.note ?? null);
    return this.get(caller, id);
  }

  async financeApprove(caller: Caller, id: string, input: { expectedVersion: number; note?: string | null }) {
    const pre = await this.visible(caller, id);
    this.requireFinance(caller, pre);
    await this.step(caller, id, input.expectedVersion, ['PENDING_FINANCE'], async (tx, w) => {
      if (!isSuperAdmin(caller) && (w.createdBy === caller.userId || w.submittedBy === caller.userId || w.qaBy === caller.userId))
        throw sod('Finance approval needs a third person (not the maker or the QA approver)');
      await this.repo.updateWriteOff(tx, id, { status: 'APPROVED', financeBy: caller.userId, financeAt: new Date() });
      return 'write_off.finance_approved';
    }, input.note ?? null);
    return this.get(caller, id);
  }

  async reject(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    const pre = await this.visible(caller, id);
    if (pre.status === 'PENDING_FINANCE') this.requireFinance(caller, pre);
    else if (!caller.access.isGlobal('quality.deviation_close')) throw new ForbiddenError('Needs a QA approver (quality.deviation_close)');
    await this.step(caller, id, input.expectedVersion, [pre.status === 'PENDING_FINANCE' ? 'PENDING_FINANCE' : 'PENDING_QA'], async (tx, w) => {
      if (!isSuperAdmin(caller) && (w.createdBy === caller.userId || w.submittedBy === caller.userId)) throw sod('The maker of the write-off cannot reject it');
      await this.repo.updateWriteOff(tx, id, {
        status: 'REJECTED',
        rejectedBy: caller.userId,
        rejectedAt: new Date(),
        rejectReason: input.reason,
      });
      await this.deps.quarantineService.dispositionDone(tx, id, null, caller.userId);
      return 'write_off.rejected';
    }, input.reason);
    return this.get(caller, id);
  }

  async cancel(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    const pre = await this.visible(caller, id);
    caller.access.require('quality.hold_create', pre.warehouseId);
    await this.step(caller, id, input.expectedVersion, ['DRAFT'], async (tx) => {
      await this.repo.updateWriteOff(tx, id, {
        status: 'CANCELLED',
        cancelledBy: caller.userId,
        cancelledAt: new Date(),
        cancelReason: input.reason,
      });
      await this.deps.quarantineService.dispositionDone(tx, id, null, caller.userId);
      return 'write_off.cancelled';
    }, input.reason);
    return this.get(caller, id);
  }

  /** Destruction certificate → POSTED: stock → WRITTEN_OFF, hold closed, vendor charges raised. */
  async certificate(caller: Caller, id: string, input: { expectedVersion: number; receipt: string }) {
    const pre = await this.visible(caller, id);
    caller.access.require('quality.hold_create', pre.warehouseId);
    const file = this.deps.mediaClient.verify(input.receipt, caller.userId, 'body.receipt', 'wms_document');
    await this.step(caller, id, input.expectedVersion, ['APPROVED'], async (tx, w) => {
      // Hold before stock positions (same order as a hold disposition).
      await this.deps.quarantineService.dispositionDone(tx, id, 'DISPOSED', caller.userId);
      await this.deps.stockEngine.apply(
        tx,
        w.lines.map(
          (l) =>
            ({
              type: 'WRITE_OFF',
              from: l.fromStatus as StockMove['from'],
              to: 'WRITTEN_OFF',
              qty: l.qty,
              source: { id: l.positionId },
            }) satisfies StockMove,
        ),
        {
          commandId: uuidv7(),
          kind: 'WRITE_OFF',
          refType: 'WRITE_OFF',
          refId: w.id,
          refNo: w.woNo,
          reason: `${w.woNo}: ${w.reason}`,
          actorUserId: caller.userId,
          requestId: caller.requestId,
          enforce: 'system',
        },
      );
      // D-77 W19.03: FarmX-borne SOR / JIT units lost in custody still pay the vendor (LOSS title).
      await this.deps.titleEvents.lossInTx(tx, {
        sourceType: 'WRITE_OFF',
        sourceId: w.id,
        refNo: w.woNo,
        warehouseId: w.warehouseId,
        lines: w.lines
          .filter((l) => l.borneBy === 'FARMX')
          .map((l) => ({ key: `line:${String(l.lineNo)}`, ownerType: l.ownerType, vendorId: l.vendorId, variantId: w.variantId, batchId: w.batchId, qty: l.qty })),
      });
      const now = new Date();
      await this.repo.updateWriteOff(tx, id, { status: 'POSTED', certificateKey: file.key, postedBy: caller.userId, postedAt: now });
      const byVendor = new Map<string, { paise: bigint; qty: number }>();
      for (const l of w.lines)
        if (l.borneBy === 'VENDOR' && l.vendorId !== null) {
          const v = byVendor.get(l.vendorId) ?? { paise: 0n, qty: 0 };
          byVendor.set(l.vendorId, { paise: v.paise + l.valuePaise, qty: v.qty + l.qty });
        }
      for (const [vendorId, v] of byVendor)
        await emitWarehouseEvent(
          tx,
          'warehouse.vendor_charge_raised.v1',
          {
            kind: 'WRITE_OFF',
            sourceRef: `${w.woNo}:${vendorId}`,
            sourceId: w.id,
            sourceNo: w.woNo,
            vendorId,
            warehouseId: w.warehouseId,
            variantId: w.variantId,
            qty: v.qty,
            amountPaise: v.paise.toString(),
            reasonCode: w.reasonCode,
            raisedAt: now.toISOString(),
          },
          caller.requestId,
        );
      return 'write_off.posted';
    });
    return this.get(caller, id);
  }

  async get(caller: Caller, id: string) {
    const w = await this.visible(caller, id);
    const history = await this.deps.auditService.forTargets([id], null, 100);
    return { ...this.view(w), timeline: history };
  }

  async list(caller: Caller, q: { warehouseId?: string; status?: string; source?: string; batchId?: string }, p: Paging) {
    if (q.warehouseId !== undefined) caller.access.require('quality.view', q.warehouseId);
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.writeOffs(caller.access.scope('quality.view'), {
      ...q,
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const page = toPageResult(rows, { limit: p.limit }, (w) => [w.id]);
    return { ...page, items: page.items.map((w) => this.view(w)) };
  }

  private requireFinance(caller: Caller, w: WriteOffRow) {
    const key = w.requiredPermission ?? 'inventory.write_off';
    if (!caller.access.isGlobal(key)) throw new ForbiddenError(`Needs a Finance approver (${key})`);
  }

  private async visible(caller: Caller, id: string): Promise<WriteOffRow> {
    const w = await this.repo.writeOff(id);
    if (w === null || !caller.access.can('quality.view', w.warehouseId)) throw new NotFoundError('Write-off');
    return w;
  }

  private async step(
    caller: Caller,
    id: string,
    expectedVersion: number,
    from: readonly string[],
    run: (tx: Tx, w: WriteOffRow) => Promise<string>,
    reason: string | null = null,
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const w = await this.repo.lockWriteOff(tx, id);
      if (w === null) throw new NotFoundError('Write-off');
      if (!from.includes(w.status)) throw conflict(`The write-off is ${LABEL[w.status] ?? w.status}`, 'INVALID_STATE');
      if (w.version !== expectedVersion)
        throw conflict('The write-off changed meanwhile; reload', 'VERSION_CONFLICT', { currentVersion: w.version });
      const action = await run(tx, w);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action,
        targetType: 'write_off',
        targetId: id,
        after: { woNo: w.woNo },
        reason,
      });
    });
  }

  private view(w: WriteOffRow) {
    const paise = (b: bigint) => Number(b);
    return {
      id: w.id,
      woNo: w.woNo,
      warehouseId: w.warehouseId,
      variantId: w.variantId,
      batchId: w.batchId,
      source: w.source,
      sourceId: w.sourceId,
      reasonCode: w.reasonCode,
      reason: w.reason,
      qty: w.qty,
      valuePaise: paise(w.valuePaise),
      vendorBornePaise: paise(w.vendorBornePaise),
      farmxBornePaise: paise(w.valuePaise - w.vendorBornePaise),
      manualCost: w.manualCost,
      status: w.status,
      statusLabel: LABEL[w.status] ?? w.status,
      approvalTier: w.approvalTier,
      requiredPermission: w.requiredPermission,
      evidenceKeys: w.evidenceKeys,
      certificateKey: w.certificateKey,
      createdBy: w.createdBy,
      createdAt: w.createdAt,
      submittedBy: w.submittedBy,
      qaBy: w.qaBy,
      qaAt: w.qaAt,
      financeBy: w.financeBy,
      financeAt: w.financeAt,
      postedAt: w.postedAt,
      rejectReason: w.rejectReason,
      cancelReason: w.cancelReason,
      version: w.version,
      lines: w.lines.map((l) => ({
        lineNo: l.lineNo,
        positionId: l.positionId,
        fromStatus: l.fromStatus,
        ownerType: l.ownerType,
        vendorId: l.vendorId,
        qty: l.qty,
        unitCostPaise: paise(l.unitCostPaise),
        costBasis: l.costBasis,
        valuePaise: paise(l.valuePaise),
        borneBy: l.borneBy,
      })),
    };
  }
}
