import { AppError, ConflictError, ErrorCode, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import type { Paging } from '../../middleware/paging.js';
import { decodeCursor, toPageResult } from '../../middleware/paging.js';
import type { Actor } from '../audit/index.js';
import type { ApplyContext, StockMove } from '../stock/index.js';
import type { HoldRow, InvestigationRow } from './quarantine.repository.js';
import { borneBy, daysTo, type Disposition, type ExpiryBucket, ladderTier, spread, type WriteOffReason } from './quarantine.rules.js';

export interface HoldPosition {
  positionId: string;
  qty: number;
}
interface ChecklistItem {
  key: string;
  label: string;
  done: boolean;
  note?: string | null;
}

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const conflict = (message: string, reason: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });
const stale = (version: number) =>
  conflict('This record changed meanwhile; reload', 'VERSION_CONFLICT', { currentVersion: version });

const HOLD_LABEL: Record<string, string> = {
  ACTIVE: 'On hold',
  UNDER_INVESTIGATION: 'Under investigation',
  DISPOSITION_PENDING: 'Disposition pending',
  CLOSED: 'Closed',
  CANCELLED: 'Cancelled',
};
const QI_LABEL: Record<string, string> = {
  OPEN: 'Open',
  SUBMITTED: 'Waiting for QA decision',
  DECIDED: 'Decided',
  CANCELLED: 'Cancelled',
};
const DEFAULT_CHECKLIST: ChecklistItem[] = [
  { key: 'PHYSICAL_CHECK', label: 'Physical inspection of the stock', done: false },
  { key: 'RECORDS', label: 'Receipt, COA and storage records reviewed', done: false },
  { key: 'TEMPERATURE', label: 'Temperature history reviewed', done: false },
  { key: 'ROOT_CAUSE', label: 'Root cause identified', done: false },
];

/**
 * D-77 W14.01–W14.08: quality holds (QH-) and investigations (QI-, shared with W10). A hold moves
 * AVAILABLE stock of one batch to QUARANTINED and remembers the exact positions; only a decided
 * investigation leads to its disposition (release by Super Admin, return to vendor, disposal).
 * D-84: the outcome of a returned unit's hold also settles who pays for it (`wmsReturns`).
 * Lock order: hold, then investigation, then the return it came from, then stock positions (engine).
 */
export class QuarantineService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'quarantineRepository'
      | 'stockRepository'
      | 'stockService'
      | 'stockEngine'
      | 'warehousesService'
      | 'auditService'
      | 'runInTransaction'
      | 'fulfilmentExceptions'
      | 'quarantineWriteOffs'
      | 'vendorReturns'
      | 'wmsReturns'
    >,
  ) {}

  private get repo() {
    return this.deps.quarantineRepository;
  }

  // ── holds ──

  async createHold(
    caller: Caller,
    input: {
      warehouseId: string;
      batchId: string;
      binId?: string | null;
      qty?: number;
      reasonCode: string;
      notes: string;
      evidenceKeys?: string[];
      source?: string;
      sourceRef?: string | null;
    },
  ) {
    await this.deps.warehousesService.requireVisible(caller, input.warehouseId, 'quality.hold_create');
    const batch = await this.deps.stockRepository.batch(input.batchId);
    if (batch === null) throw new NotFoundError('Batch');
    const id = await this.deps.runInTransaction((tx) =>
      this.holdInTx(tx, actorOf(caller), { ...input, variantId: batch.variantId }, { access: caller.access }),
    );
    return this.getHold(caller, id);
  }

  /**
   * AVAILABLE → QUARANTINED of a batch (optionally one bin) + the QH- row + audit, in the caller's
   * tx. `actor.userId` null = the system (cold-chain excursion hold, engine enforce 'system').
   */
  async holdInTx(
    tx: Tx,
    actor: Actor,
    input: {
      warehouseId: string;
      batchId: string;
      variantId: string;
      binId?: string | null;
      qty?: number;
      reasonCode: string;
      notes: string;
      evidenceKeys?: string[];
      source?: string;
      sourceRef?: string | null;
      /** D-77 W17: returned goods are held from RETURNED, on their exact position. */
      from?: 'AVAILABLE' | 'RETURNED';
      positionId?: string;
      /** D-77 W19.06: only this owner's units (SOR ageing never holds FarmX stock of the batch). */
      owner?: { ownerType: string; vendorId: string };
    },
    enforce: ApplyContext['enforce'],
  ): Promise<string> {
    const id = uuidv7();
    const from = input.from ?? 'AVAILABLE';
    const locked =
      input.positionId === undefined
        ? await this.deps.stockRepository.lockBatchPositions(tx, input.warehouseId, input.batchId, input.binId)
        : (await this.deps.stockRepository.lockPositions(tx, [input.positionId])).filter(
            (p) => p.warehouseId === input.warehouseId && p.batchId === input.batchId,
          );
    const positions = locked
      .filter((p) => input.owner === undefined || (p.ownerType === input.owner.ownerType && p.vendorId === input.owner.vendorId))
      .map((p) => ({ id: p.id, have: from === 'RETURNED' ? p.returned : p.available }))
      .sort((a, b) => b.have - a.have);
    const have = positions.reduce((s, p) => s + p.have, 0);
    const want = input.qty ?? have;
    const picks = want > 0 && want <= have ? spread(positions, want) : [];
    if (picks.length === 0)
      throw conflict(`Only ${String(have)} units are ${from === 'RETURNED' ? 'returned' : 'available'} in this batch here`, 'INSUFFICIENT_STOCK', { available: have });
    const holdNo = await this.deps.stockService.nextDocNo(tx, 'QH');
    await this.deps.stockEngine.apply(
      tx,
      picks.map((p) => ({ type: 'QUARANTINE', from, to: 'QUARANTINED', qty: p.qty, source: { id: p.row.id } }) satisfies StockMove),
      {
        commandId: uuidv7(),
        kind: 'QUARANTINE',
        refType: 'QUALITY_HOLD',
        refId: id,
        refNo: holdNo,
        reason: input.notes,
        actorUserId: actor.userId,
        requestId: actor.requestId ?? uuidv7(),
        enforce,
      },
    );
    await this.repo.createHold(tx, {
      id,
      holdNo,
      warehouseId: input.warehouseId,
      variantId: input.variantId,
      batchId: input.batchId,
      binId: input.binId ?? null,
      qty: want,
      positions: picks.map((p) => ({ positionId: p.row.id, qty: p.qty })),
      reasonCode: input.reasonCode,
      source: input.source ?? 'MANUAL',
      sourceRef: input.sourceRef ?? null,
      notes: input.notes,
      evidenceKeys: input.evidenceKeys ?? [],
      createdBy: actor.userId,
    });
    await this.deps.auditService.record(tx, actor, {
      action: 'quality_hold.created',
      targetType: 'quality_hold',
      targetId: id,
      after: { holdNo, batchId: input.batchId, qty: want, reasonCode: input.reasonCode },
      reason: input.notes,
    });
    return id;
  }

  async getHold(caller: Caller, id: string) {
    const h = await this.visibleHold(caller, id);
    const [batch, inv, history, returned] = await Promise.all([
      this.deps.stockRepository.batch(h.batchId),
      h.investigationId === null ? null : this.repo.investigation(h.investigationId),
      this.deps.auditService.forTargets([h.id], null, 100),
      this.deps.wmsReturns.unitOfHold(h),
    ]);
    const [variant] = await this.deps.stockService.projection([h.variantId]);
    return {
      ...this.holdSummary(h),
      positions: h.positions as unknown as HoldPosition[],
      evidenceKeys: h.evidenceKeys,
      batch:
        batch === null
          ? null
          : {
              id: batch.id,
              batchNo: batch.batchNo,
              expiryDate: batch.expiryDate,
              qualityState: batch.qualityState,
              qualityBlocked: batch.qualityBlocked,
            },
      product: variant === undefined ? null : { variantId: variant.variantId, sku: variant.sku, name: variant.name },
      investigation: inv === null ? null : this.investigationView(inv),
      /** D-84: the returned unit on hold; `open` = a disposal must say who pays. */
      returnedUnit: returned,
      timeline: history,
    };
  }

  async holds(
    caller: Caller,
    q: { warehouseId?: string; status?: string; reasonCode?: string; batchId?: string; q?: string },
    p: Paging,
  ) {
    if (q.warehouseId !== undefined) caller.access.require('quality.view', q.warehouseId);
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.holds(caller.access.scope('quality.view'), {
      ...q,
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const page = toPageResult(rows, { limit: p.limit }, (h) => [h.id]);
    // D-78 C49: product and batch on each row.
    const [variants, batches] = await Promise.all([
      this.deps.stockService.projection(page.items.map((h) => h.variantId)),
      this.deps.stockService.batchFacts(page.items.map((h) => h.batchId)),
    ]);
    return {
      ...page,
      items: page.items.map((h) => {
        const v = variants.find((x) => x.variantId === h.variantId);
        const b = batches.find((x) => x.id === h.batchId);
        return {
          ...this.holdSummary(h),
          product: v === undefined ? null : { sku: v.sku, name: v.name },
          batchNo: b?.batchNo ?? null,
          expiryDate: b?.expiryDate ?? null,
        };
      }),
    };
  }

  /** "Escalate to QA": one W15 QUALITY exception per hold (deduped), linked back to it. */
  async escalate(caller: Caller, id: string, input: { note: string }) {
    const pre = await this.visibleHold(caller, id);
    caller.access.require('quality.hold_create', pre.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      const h = await this.lockOpenHold(tx, id);
      const ex = await this.deps.fulfilmentExceptions.raise(tx, {
        type: 'QUALITY',
        severity: 'HIGH',
        warehouseId: h.warehouseId,
        variantId: h.variantId,
        batchId: h.batchId,
        binId: h.binId,
        impactedQty: h.qty,
        title: `Quality hold ${h.holdNo} escalated to QA (${h.reasonCode})`,
        diagnostic: { holdNo: h.holdNo, reasonCode: h.reasonCode, note: input.note },
        dedupeKey: `hold:${h.id}`,
        reportedBy: caller.userId,
        links: [{ refType: 'QUALITY_HOLD', refId: h.id, label: h.holdNo }],
      });
      await this.repo.updateHold(tx, h.id, { exceptionId: ex.id });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'quality_hold.escalated',
        targetType: 'quality_hold',
        targetId: h.id,
        after: { exceptionId: ex.id, exNo: ex.exNo },
        reason: input.note,
      });
    });
    return this.getHold(caller, id);
  }

  /** ACTIVE hold raised in error: Super Admin puts the stock back to AVAILABLE. */
  async cancelHold(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    this.requireRelease(caller);
    await this.deps.runInTransaction(async (tx) => {
      const h = await this.repo.lockHold(tx, id);
      if (h === null) throw new NotFoundError('Hold');
      if (h.status !== 'ACTIVE') throw conflict(`The hold is ${HOLD_LABEL[h.status] ?? h.status}`, 'INVALID_STATE');
      if (h.version !== input.expectedVersion) throw stale(h.version);
      await this.deps.wmsReturns.holdDecided(tx, caller, { ...h, positions: h.positions as unknown as HoldPosition[] }, 'RELEASE');
      await this.moveBack(tx, caller, h, 'QUALITY_HOLD_CANCEL', input.reason);
      await this.repo.updateHold(tx, h.id, {
        status: 'CANCELLED',
        outcome: 'CANCELLED',
        closedBy: caller.userId,
        closedAt: new Date(),
        closeReason: input.reason,
      });
      await this.audit(tx, caller, 'quality_hold.cancelled', h, input.reason);
    });
    return this.getHold(caller, id);
  }

  /**
   * W14.08: carry out the investigation decision. RELEASE needs GLOBAL inventory.quarantine_release
   * and a batch quality-service has not blocked; RTV / DISPOSAL open the return / write-off that
   * closes the hold when it completes.
   */
  async disposition(
    caller: Caller,
    id: string,
    input: {
      type: Disposition;
      expectedVersion: number;
      reason: string;
      reasonCode?: string;
      unitCostPaise?: number;
      borneBy?: 'VENDOR' | 'FARMX' | 'LOGISTICS';
      evidenceKeys?: string[];
    },
  ) {
    const pre = await this.visibleHold(caller, id);
    if (input.type === 'RELEASE') this.requireRelease(caller);
    else caller.access.require('quality.hold_create', pre.warehouseId);
    const batch = await this.deps.stockRepository.batch(pre.batchId);
    if (batch === null) throw new NotFoundError('Batch');
    if (input.type === 'RELEASE' && (batch.qualityBlocked || batch.qualityState === 'RECALLED' || batch.qualityState === 'QUARANTINED'))
      throw conflict('Quality has blocked this batch; release it in Quality release first', 'BATCH_BLOCKED', {
        qualityState: batch.qualityState,
      });
    // Cost is read before the transaction (no pool reads under row locks).
    const cost = input.type === 'DISPOSAL' ? await this.deps.quarantineWriteOffs.unitCost(pre.warehouseId, pre.variantId, input.unitCostPaise) : null;
    const costs = input.type === 'RTV' ? await this.deps.vendorReturns.costs(pre.warehouseId, [pre.variantId]) : undefined;
    await this.deps.runInTransaction(async (tx) => {
      const h = await this.repo.lockHold(tx, id);
      if (h === null) throw new NotFoundError('Hold');
      if (h.status !== 'DISPOSITION_PENDING')
        throw conflict('Decide the investigation first', 'INVESTIGATION_NOT_DECIDED');
      if (h.version !== input.expectedVersion) throw stale(h.version);
      if (h.dispositionType !== input.type)
        throw conflict(`The investigation decided ${h.dispositionType ?? '-'}`, 'DISPOSITION_MISMATCH', { decided: h.dispositionType });
      if (h.dispositionId !== null) throw conflict('A return or write-off is already open for this hold', 'DISPOSITION_OPEN');
      const held = h.positions as unknown as HoldPosition[];
      const settled = await this.deps.wmsReturns.holdDecided(tx, caller, { ...h, positions: held }, input.type, input.borneBy);
      const positions = settled?.positions ?? held;
      const picks = positions.map((p) => ({ ...p, fromStatus: 'QUARANTINED' as const }));
      if (input.type === 'RELEASE') {
        await this.moveBack(tx, caller, h, 'QC_RELEASE', input.reason);
        await this.repo.updateHold(tx, h.id, {
          status: 'CLOSED',
          outcome: 'RELEASED',
          closedBy: caller.userId,
          closedAt: new Date(),
          closeReason: input.reason,
        });
        await this.audit(tx, caller, 'quality_hold.released', h, input.reason);
        return;
      }
      const docId =
        input.type === 'RTV'
          ? await this.deps.vendorReturns.createInTx(tx, caller, {
              warehouseId: h.warehouseId,
              vendorId: null,
              source: 'HOLD',
              sourceId: h.id,
              reason: input.reason,
              picks,
              ...(costs === undefined ? {} : { costs }),
            })
          : await this.deps.quarantineWriteOffs.createInTx(tx, caller, {
              warehouseId: h.warehouseId,
              batchId: h.batchId,
              variantId: h.variantId,
              source: 'HOLD',
              sourceId: h.id,
              reasonCode: this.writeOffReason(input.reasonCode ?? 'DAMAGE', settled?.bearer),
              reason: input.reason,
              picks,
              cost,
              evidenceKeys: input.evidenceKeys ?? [],
            });
      await this.repo.updateHold(tx, h.id, { dispositionId: docId, positions: positions as unknown as object[] });
      await this.audit(tx, caller, `quality_hold.${input.type.toLowerCase()}_opened`, h, input.reason);
    });
    return this.getHold(caller, id);
  }

  /** A write-off posted / return dispatched → hold CLOSED; rejected / cancelled → free for another. */
  async dispositionDone(tx: Tx, docId: string, outcome: 'DISPOSED' | 'RTV' | null, by: string): Promise<void> {
    const h = await this.repo.holdByDisposition(tx, docId);
    if (h === null) return;
    await this.repo.lockHold(tx, h.id);
    await this.repo.updateHold(
      tx,
      h.id,
      outcome === null
        ? { dispositionId: null }
        : { status: 'CLOSED', outcome, closedBy: by, closedAt: new Date() },
    );
  }

  // ── investigations ──

  /** "Start investigation" on a hold (QI-, source HOLD). */
  async openForHold(caller: Caller, holdId: string) {
    const pre = await this.visibleHold(caller, holdId);
    caller.access.require('quality.hold_create', pre.warehouseId);
    const id = await this.deps.runInTransaction(async (tx) => {
      const h = await this.repo.lockHold(tx, holdId);
      if (h === null) throw new NotFoundError('Hold');
      if (h.status !== 'ACTIVE') throw conflict('An investigation is already running or done', 'INVESTIGATION_EXISTS');
      const inv = await this.openInTx(tx, caller, {
        warehouseId: h.warehouseId,
        source: 'HOLD',
        sourceId: h.id,
        batchId: h.batchId,
      });
      await this.repo.updateHold(tx, h.id, { status: 'UNDER_INVESTIGATION', investigationId: inv });
      return inv;
    });
    return this.investigation(caller, id);
  }

  /** In the caller's tx (hold, cold-chain excursion, return, COA). 409 when one is open for the source. */
  async openInTx(
    tx: Tx,
    caller: Caller,
    s: { warehouseId: string; source: string; sourceId: string; batchId: string | null },
  ): Promise<string> {
    const open = await tx.wmsInvestigation.findFirst({
      where: { source: s.source, sourceId: s.sourceId, status: { not: 'CANCELLED' } },
      select: { id: true },
    });
    if (open !== null) throw conflict('An investigation is already open for this', 'INVESTIGATION_EXISTS', { investigationId: open.id });
    const row = await this.repo.createInvestigation(tx, {
      id: uuidv7(),
      qiNo: await this.deps.stockService.nextDocNo(tx, 'QI'),
      warehouseId: s.warehouseId,
      source: s.source,
      sourceId: s.sourceId,
      batchId: s.batchId,
      checklist: DEFAULT_CHECKLIST as unknown as object,
      openedBy: caller.userId,
    });
    await this.deps.auditService.record(tx, actorOf(caller), {
      action: 'investigation.opened',
      targetType: 'investigation',
      targetId: row.id,
      after: { qiNo: row.qiNo, source: s.source, sourceId: s.sourceId },
    });
    return row.id;
  }

  async investigation(caller: Caller, id: string) {
    const inv = await this.repo.investigation(id);
    if (inv === null || !caller.access.can('quality.view', inv.warehouseId)) throw new NotFoundError('Investigation');
    const history = await this.deps.auditService.forTargets([id], null, 100);
    return { ...this.investigationView(inv), timeline: history };
  }

  async investigations(caller: Caller, q: { warehouseId?: string; status?: string; source?: string }, p: Paging) {
    if (q.warehouseId !== undefined) caller.access.require('quality.view', q.warehouseId);
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.investigations(caller.access.scope('quality.view'), {
      ...q,
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const page = toPageResult(rows, { limit: p.limit }, (i) => [i.id]);
    return { ...page, items: page.items.map((i) => this.investigationView(i)) };
  }

  async patchInvestigation(
    caller: Caller,
    id: string,
    input: {
      expectedVersion: number;
      checklist?: ChecklistItem[];
      findings?: string;
      rootCause?: string | null;
      evidenceKeys?: string[];
    },
  ) {
    await this.stepInvestigation(caller, id, input.expectedVersion, ['OPEN'], 'quality.hold_create', async (tx, inv) => {
      const evidence = input.evidenceKeys === undefined ? undefined : [...new Set([...inv.evidenceKeys, ...input.evidenceKeys])];
      if (evidence !== undefined && evidence.length > 12)
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'At most 12 evidence files', 422, { details: { reason: 'TOO_MANY_FILES' } });
      await this.repo.updateInvestigation(tx, id, {
        ...(input.checklist === undefined ? {} : { checklist: input.checklist as unknown as object }),
        ...(input.findings === undefined ? {} : { findings: input.findings }),
        ...(input.rootCause === undefined ? {} : { rootCause: input.rootCause }),
        ...(evidence === undefined ? {} : { evidenceKeys: evidence }),
      });
      return 'investigation.updated';
    });
    return this.investigation(caller, id);
  }

  async submitInvestigation(caller: Caller, id: string, input: { expectedVersion: number }) {
    await this.stepInvestigation(caller, id, input.expectedVersion, ['OPEN'], 'quality.hold_create', async (tx, inv) => {
      if ((inv.findings ?? '').trim().length < 5)
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Write the findings before submitting', 422, {
          details: { reason: 'FINDINGS_REQUIRED' },
        });
      await this.repo.updateInvestigation(tx, id, { status: 'SUBMITTED', submittedBy: caller.userId, submittedAt: new Date() });
      return 'investigation.submitted';
    });
    return this.investigation(caller, id);
  }

  /** QA decision (GLOBAL quality.deviation_close, ≠ opener / submitter) → hold DISPOSITION_PENDING. */
  async decideInvestigation(caller: Caller, id: string, input: { expectedVersion: number; decision: Disposition; note: string }) {
    if (!caller.access.isGlobal('quality.deviation_close'))
      throw new ForbiddenError('Needs a QA approver (quality.deviation_close)');
    await this.stepInvestigation(caller, id, input.expectedVersion, ['SUBMITTED'], null, async (tx, inv, holds) => {
      if (input.decision !== 'DISPOSAL') await this.refuseLossBooked(tx, holds);
      await this.repo.updateInvestigation(tx, id, {
        status: 'DECIDED',
        decision: input.decision,
        decisionNote: input.note,
        decidedBy: caller.userId,
        decidedAt: new Date(),
      });
      for (const hold of holds) await this.repo.updateHold(tx, hold.id, { status: 'DISPOSITION_PENDING', dispositionType: input.decision });
      return 'investigation.decided';
    }, input.note);
    return this.investigation(caller, id);
  }

  async cancelInvestigation(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    await this.stepInvestigation(caller, id, input.expectedVersion, ['OPEN', 'SUBMITTED'], 'quality.hold_create', async (tx, _inv, holds) => {
      await this.repo.updateInvestigation(tx, id, {
        status: 'CANCELLED',
        cancelledBy: caller.userId,
        cancelledAt: new Date(),
        cancelReason: input.reason,
      });
      for (const hold of holds) await this.repo.updateHold(tx, hold.id, { status: 'ACTIVE', investigationId: null });
      return 'investigation.cancelled';
    }, input.reason);
    return this.investigation(caller, id);
  }

  // ── expiry (W14.04 / W14.05) and dashboard (W14.01) ──

  async expiry(
    caller: Caller,
    f: { warehouseId?: string; bucket: ExpiryBucket; ownerType?: string; q?: string },
    p: Paging,
  ) {
    if (f.warehouseId !== undefined) caller.access.require('quality.view', f.warehouseId);
    const rows = await this.repo.expiry(caller.access.scope('quality.view'), f, {
      limit: p.limit,
      after: decodeCursor(p.cursor),
    });
    const page = toPageResult(rows, { limit: p.limit }, (r) => [r.expiryDate.toISOString().slice(0, 10), r.positionId]);
    const today = new Date(`${new Date(Date.now() + 19_800_000).toISOString().slice(0, 10)}T00:00:00Z`);
    return {
      ...page,
      items: page.items.map((r) => {
        const days = daysTo(r.expiryDate, today) ?? 0;
        const vendorId = r.vendorId ?? r.batchVendorId;
        return {
          positionId: r.positionId,
          warehouseId: r.warehouseId,
          product: { variantId: r.variantId, sku: r.sku, name: r.name, packLabel: r.packLabel },
          batch: { id: r.batchId, batchNo: r.batchNo },
          binId: r.binId,
          ownerType: r.ownerType,
          vendorId,
          expiryDate: r.expiryDate.toISOString().slice(0, 10),
          daysToExpiry: days,
          ladder: ladderTier(days),
          available: r.available,
          qcHold: r.qcHold,
          reserved: r.reserved,
          quarantined: r.quarantined,
          damaged: r.damaged,
          expired: r.expired,
          onHand: r.onHand,
          // Vendor-owned stock goes back to its vendor (expiry is vendor risk under SOR / JIT).
          rtvEligible: r.ownerType !== 'FARMX' && vendorId !== null,
        };
      }),
    };
  }

  async kpis(caller: Caller, warehouseId?: string) {
    if (warehouseId !== undefined) caller.access.require('quality.view', warehouseId);
    const { e, d, reasons } = await this.repo.kpis(caller.access.scope('quality.view'), warehouseId);
    return {
      holds: { open: d?.holds ?? 0, units: d?.holdUnits ?? 0, byReason: reasons },
      investigationsOpen: d?.investigations ?? 0,
      releasePending: d?.pendingRelease ?? 0,
      nearExpiry: { '0-30': e?.d0 ?? 0, '31-60': e?.d31 ?? 0, '61-90': e?.d61 ?? 0 },
      expired: { units: e?.expiredUnits ?? 0, batches: e?.expiredBatches ?? 0 },
      recallActive: e?.recalled ?? 0,
      rtvPending: d?.rtvPending ?? 0,
      disposalPending: d?.disposalPending ?? 0,
    };
  }

  // ── helpers ──

  /** D-84: a vendor that pays for its returned unit must not be paid again by the write-off's reason. */
  private writeOffReason(asked: string, bearer: string | undefined): string {
    return bearer === 'VENDOR' && borneBy(asked as WriteOffReason, 'SOR') !== 'VENDOR' ? 'VENDOR_CAUSED' : asked;
  }

  /** D-84: units booked as a loss can only be disposed of; another decision would leave the hold stuck. */
  private async refuseLossBooked(tx: Tx, holds: readonly HoldRow[]) {
    for (const p of holds.flatMap((h) => h.positions as unknown as HoldPosition[]))
      if ((await this.deps.stockRepository.position(p.positionId, tx))?.ownerType === 'LOSS_BOOKED')
        throw conflict('The loss of these units is booked already: they can only be disposed of', 'LOSS_BOOKED');
  }

  private requireRelease(caller: Caller) {
    if (!caller.access.isGlobal('inventory.quarantine_release'))
      throw new ForbiddenError('Only a Super Admin releases quarantine (inventory.quarantine_release)');
  }

  private async visibleHold(caller: Caller, id: string): Promise<HoldRow> {
    const h = await this.repo.hold(id);
    if (h === null || !caller.access.can('quality.view', h.warehouseId)) throw new NotFoundError('Hold');
    return h;
  }

  private async lockOpenHold(tx: Tx, id: string): Promise<HoldRow> {
    const h = await this.repo.lockHold(tx, id);
    if (h === null) throw new NotFoundError('Hold');
    if (h.status === 'CLOSED' || h.status === 'CANCELLED') throw conflict(`The hold is ${HOLD_LABEL[h.status] ?? h.status}`, 'INVALID_STATE');
    return h;
  }

  /** QUARANTINED → AVAILABLE on the exact positions the hold filled (engine refuses if moved meanwhile). */
  private async moveBack(tx: Tx, caller: Caller, h: HoldRow, kind: string, reason: string) {
    await this.deps.stockEngine.apply(
      tx,
      (h.positions as unknown as HoldPosition[]).map(
        (p) => ({ type: 'QC_RELEASE', from: 'QUARANTINED', to: 'AVAILABLE', qty: p.qty, source: { id: p.positionId } }) satisfies StockMove,
      ),
      {
        commandId: uuidv7(),
        kind,
        refType: 'QUALITY_HOLD',
        refId: h.id,
        refNo: h.holdNo,
        reason,
        actorUserId: caller.userId,
        requestId: caller.requestId,
        enforce: 'system',
      },
    );
  }

  private async stepInvestigation(
    caller: Caller,
    id: string,
    expectedVersion: number,
    from: readonly string[],
    key: string | null,
    run: (tx: Tx, inv: InvestigationRow, holds: HoldRow[]) => Promise<string>,
    reason?: string,
  ) {
    const pre = await this.repo.investigation(id);
    if (pre === null || !caller.access.can('quality.view', pre.warehouseId)) throw new NotFoundError('Investigation');
    if (key !== null) caller.access.require(key, pre.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      // A hold's own QI, or (cold excursion) every hold the excursion's QI covers. Holds first, then the QI.
      const holds =
        pre.source === 'HOLD'
          ? [await this.repo.lockHold(tx, pre.sourceId)].filter((h): h is HoldRow => h !== null)
          : await this.repo.lockHoldsOf(tx, id);
      const inv = await this.repo.lockInvestigation(tx, id);
      if (inv === null) throw new NotFoundError('Investigation');
      if (!from.includes(inv.status)) throw conflict(`The investigation is ${QI_LABEL[inv.status] ?? inv.status}`, 'INVALID_STATE');
      if (inv.version !== expectedVersion) throw stale(inv.version);
      const action = await run(tx, inv, holds);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action,
        targetType: 'investigation',
        targetId: id,
        after: { qiNo: inv.qiNo },
        reason: reason ?? null,
      });
    });
  }

  private audit(tx: Tx, caller: Caller, action: string, h: HoldRow, reason: string) {
    return this.deps.auditService.record(tx, actorOf(caller), {
      action,
      targetType: 'quality_hold',
      targetId: h.id,
      after: { holdNo: h.holdNo, qty: h.qty },
      reason,
    });
  }

  private holdSummary(h: HoldRow) {
    return {
      id: h.id,
      holdNo: h.holdNo,
      warehouseId: h.warehouseId,
      variantId: h.variantId,
      batchId: h.batchId,
      binId: h.binId,
      qty: h.qty,
      reasonCode: h.reasonCode,
      source: h.source,
      sourceRef: h.sourceRef,
      notes: h.notes,
      status: h.status,
      statusLabel: HOLD_LABEL[h.status] ?? h.status,
      investigationId: h.investigationId,
      dispositionType: h.dispositionType,
      dispositionId: h.dispositionId,
      outcome: h.outcome,
      exceptionId: h.exceptionId,
      createdBy: h.createdBy,
      createdAt: h.createdAt,
      closedAt: h.closedAt,
      closeReason: h.closeReason,
      version: h.version,
    };
  }

  private investigationView(i: InvestigationRow) {
    return {
      id: i.id,
      qiNo: i.qiNo,
      warehouseId: i.warehouseId,
      source: i.source,
      sourceId: i.sourceId,
      batchId: i.batchId,
      status: i.status,
      statusLabel: QI_LABEL[i.status] ?? i.status,
      checklist: i.checklist,
      findings: i.findings,
      rootCause: i.rootCause,
      evidenceKeys: i.evidenceKeys,
      decision: i.decision,
      decisionNote: i.decisionNote,
      openedBy: i.openedBy,
      openedAt: i.openedAt,
      submittedBy: i.submittedBy,
      submittedAt: i.submittedAt,
      decidedBy: i.decidedBy,
      decidedAt: i.decidedAt,
      cancelReason: i.cancelReason,
      version: i.version,
    };
  }
}
