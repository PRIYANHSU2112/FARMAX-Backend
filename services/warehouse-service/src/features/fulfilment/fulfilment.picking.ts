import { isSuperAdmin } from '@farmx/common/auth';
import { ConflictError, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, toPageResult } from '../../middleware/paging.js';
import type { FlowActor } from './fulfilment.flow.js';
import type { ScanInsert, ShortPickRow } from './fulfilment.picking.repository.js';
import type { AllocationRow, ShipmentRow } from './fulfilment.repository.js';
import { istDay } from './fulfilment.rules.js';

const actorOf = (c: Caller): FlowActor => ({
  type: 'STAFF',
  id: c.userId,
  requestId: c.requestId,
  access: c.access,
});

/** Pick-scan refusals: logged as a bad scan (outside the rolled-back tx), 409 with expected vs scanned. */
const SCAN_REASONS = new Set([
  'WRONG_BIN',
  'WRONG_SKU',
  'WRONG_BATCH',
  'EXCESS',
  'UNKNOWN_CODE',
  'UNIT_TAKEN',
  'UNIT_SCAN_REQUIRED',
]);
const pct = (n: number, d: number) => (d === 0 ? null : Math.round((n / d) * 1000) / 10);

interface PathLine {
  binId: string | null;
}

/**
 * D-75 picking (06): scan-checked picks, short picks (picker reports, a supervisor reallocates to
 * the next FEFO lot or escalates to a SHORTAGE), pick lines / pick path, pick & pack dashboard.
 */
export class FulfilmentPicking {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'fulfilmentPickingRepository'
      | 'fulfilmentRepository'
      | 'fulfilmentReadRepository'
      | 'fulfilmentFloor'
      | 'fulfilmentFefo'
      | 'fulfilmentExceptions'
      | 'fulfilmentControl'
      | 'fulfilmentQueries'
      | 'fulfilmentSync'
      | 'shipmentFlow'
      | 'stockService'
      | 'stockUnits'
      | 'storageService'
      | 'labelsService'
      | 'countsService'
      | 'authClient'
      | 'auditService'
      | 'runInTransaction'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.fulfilmentPickingRepository;
  }

  private get fr() {
    return this.deps.fulfilmentRepository;
  }

  // ── 06.04 scan & pick ──

  /**
   * One pick scan: `binCode` (bin or pallet label in it) and `code` (unit QR = 1, carton / case
   * label = its units, GS1 / GTIN / vendor barcode = `qty`, refused on unit-QR batches) are checked
   * against the allocation; the units then move RESERVED → PICKED. Every scan is logged.
   */
  async scan(
    caller: Caller,
    shipmentId: string,
    input: { allocationId: string; binCode: string; code: string; qty?: number },
  ) {
    const s0 = await this.fr.shipment(shipmentId);
    if (s0 === null) throw new NotFoundError('Shipment');
    caller.access.require('inventory.pick', s0.warehouseId);
    const a0 = (await this.fr.allocations(s0.id)).find((a) => a.id === input.allocationId);
    if (a0 === undefined) throw new NotFoundError('Allocation');
    const base: Omit<ScanInsert, 'result'> = {
      warehouseId: s0.warehouseId,
      stage: 'PICK',
      code: input.code,
      binCode: input.binCode,
      shipmentId: s0.id,
      allocationId: a0.id,
      userId: caller.userId,
    };
    try {
      const pick = await this.resolveScan(s0.warehouseId, a0, input);
      return await this.deps.runInTransaction(async (tx) => {
        const s = await this.fr.lockShipment(tx, shipmentId);
        if (s === null) throw new NotFoundError('Shipment');
        await this.mayPick(tx, caller, s, a0.binId);
        const a = await this.repo.lockAllocation(tx, a0.id);
        if (a?.shipmentId !== s.id) throw new NotFoundError('Allocation');
        const left = a.status === 'ALLOCATED' ? a.qty - a.pickedQty : 0;
        if (pick.qty > left)
          throw new ConflictError(`Only ${String(left)} left to pick on this line`, {
            details: {
              reason: 'EXCESS',
              expected: { remaining: left },
              scanned: { qty: pick.qty },
            },
          });
        if (pick.unitCodes !== undefined) {
          const c = await this.deps.stockUnits.claimForPick(tx, a.positionId, pick.unitCodes, s.id);
          if (!c.ok)
            throw new ConflictError(
              c.reason === 'UNIT_TAKEN'
                ? 'The unit is not free to pick'
                : `Scanned units fail: ${c.reason}`,
              {
                details: {
                  reason: c.reason,
                  expected: { batchId: a.batchId, binId: a.binId },
                  scanned: { codes: c.codes },
                },
              },
            );
        }
        await this.deps.fulfilmentFloor.pickInTx(tx, caller, s, [
          {
            allocationId: a.id,
            qty: pick.qty,
            ...(pick.unitCodes === undefined ? {} : { unitCodes: pick.unitCodes }),
          },
        ]);
        await this.repo.logScan(tx, { ...base, result: 'OK', qty: pick.qty });
        await this.fr.bumpDaily(tx, s.warehouseId, istDay(new Date()), { scansOk: 1 });
        const remaining = left - pick.qty;
        return {
          result: 'OK',
          allocationId: a.id,
          qty: pick.qty,
          picked: a.pickedQty + pick.qty,
          remaining,
          lineDone: remaining === 0,
          shipmentStatus: 'PICKING',
        };
      });
    } catch (err) {
      await this.badScan(base, err);
      throw err;
    }
  }

  private async resolveScan(
    warehouseId: string,
    a: AllocationRow,
    input: { binCode: string; code: string; qty?: number },
  ): Promise<{ qty: number; unitCodes?: string[] }> {
    const [[batch], [variant], locs] = await Promise.all([
      this.deps.stockService.batchRows([a.batchId]),
      this.deps.stockService.variantRows([a.variantId]),
      this.deps.storageService.binLocations(a.binId === null ? [] : [a.binId]),
    ]);
    const expected = {
      binCode: a.binId === null ? null : (locs.get(a.binId)?.binCode ?? null),
      sku: variant?.sku ?? null,
      batchNo: batch?.batchNo ?? null,
      remaining: a.qty - a.pickedQty,
    };
    const refuse = (reason: string, message: string, scanned: Record<string, unknown>) =>
      new ConflictError(message, { details: { reason, expected, scanned } });
    const labels = this.deps.labelsService;
    if (a.binId !== null) {
      let at = await this.deps.storageService.binByCode(warehouseId, input.binCode.trim());
      if (at === null) {
        const p = await labels.lookupCode(input.binCode);
        if (p?.kind === 'PARENT_LABEL')
          at = (await labels.parentUnits(p.code))?.units[0]?.binId ?? null;
      }
      if (at !== a.binId)
        throw refuse(
          'WRONG_BIN',
          `Wrong bin: pick from ${expected.binCode ?? 'the allocated bin'}`,
          { binCode: input.binCode },
        );
    }
    const r = await labels.lookupCode(input.code);
    if (r === null) throw refuse('UNKNOWN_CODE', 'Unknown code', { code: input.code });
    if (r.variantId !== a.variantId)
      throw refuse('WRONG_SKU', 'Wrong product for this line', {
        code: input.code,
        variantId: r.variantId,
      });
    if (r.kind === 'UNIT') {
      if (r.batchId !== a.batchId)
        throw refuse(
          'WRONG_BATCH',
          `Wrong batch: pick ${expected.batchNo ?? 'the allocated batch'}`,
          { code: r.code, batchId: r.batchId },
        );
      if (a.binId !== null && r.binId !== a.binId)
        throw refuse('WRONG_BIN', 'The unit is not in this bin', { code: r.code });
      return { qty: 1, unitCodes: [r.code] };
    }
    if (r.kind === 'PARENT_LABEL') {
      if (r.batchId !== a.batchId)
        throw refuse(
          'WRONG_BATCH',
          `Wrong batch: pick ${expected.batchNo ?? 'the allocated batch'}`,
          { code: r.code, batchId: r.batchId },
        );
      const units = (await labels.parentUnits(r.code))?.units ?? [];
      if (units.length === 0)
        throw refuse('UNKNOWN_CODE', 'The label holds no units', { code: r.code });
      if (a.binId !== null && units[0]?.binId !== a.binId)
        throw refuse('WRONG_BIN', 'The carton is not in this bin', { code: r.code });
      return { qty: units.length, unitCodes: units.map((u) => u.qrCode) };
    }
    if (batch?.serialized === true)
      throw refuse(
        'UNIT_SCAN_REQUIRED',
        'This batch has unit QR codes: scan each unit or its carton label',
        { code: input.code },
      );
    if (r.kind === 'GS1' && r.batchNo !== null && r.batchNo !== batch?.batchNo)
      throw refuse(
        'WRONG_BATCH',
        `Wrong batch: pick ${expected.batchNo ?? 'the allocated batch'}`,
        { code: input.code, batchNo: r.batchNo },
      );
    const qty = input.qty ?? 1;
    if (qty > expected.remaining)
      throw refuse('EXCESS', `Only ${String(expected.remaining)} left to pick on this line`, {
        qty,
      });
    return { qty };
  }

  /** A refused scan: own tx (the scan tx rolled back), bad-scan counter. Never masks the 409. */
  private async badScan(base: Omit<ScanInsert, 'result'>, err: unknown) {
    if (!(err instanceof ConflictError)) return;
    const d = err.details as { reason?: string } | null | undefined;
    if (d?.reason === undefined || !SCAN_REASONS.has(d.reason)) return;
    const reason = d.reason;
    await this.deps
      .runInTransaction(async (tx) => {
        await this.repo.logScan(tx, {
          ...base,
          result: reason,
          detail: err.details as Record<string, unknown>,
        });
        await this.fr.bumpDaily(tx, base.warehouseId, istDay(new Date()), { scansBad: 1 });
      })
      .catch((e: unknown) => {
        this.deps.logger.warn({ err: e }, 'bad pick scan not logged');
      });
  }

  /** Own task, a wave zone operator for this bin, or a supervisor (`fulfilment.manage`). */
  private async mayPick(tx: Tx, caller: Caller, s: ShipmentRow, binId: string | null) {
    if (caller.access.can('fulfilment.manage', s.warehouseId)) return;
    const t = await this.fr.openTaskOf(tx, s.id);
    if (t !== null && t.assigneeUserId === caller.userId) return;
    if (
      t?.pickBatchId != null &&
      binId !== null &&
      (await this.repo.waveStatus(tx, t.pickBatchId)) === 'RELEASED'
    ) {
      const zoneId = (await this.deps.storageService.binLocations([binId], tx)).get(binId)?.zoneId;
      if (
        zoneId !== undefined &&
        (await this.repo.zoneOperator(t.pickBatchId, zoneId)) === caller.userId
      )
        return;
    }
    throw new ConflictError('This pick is assigned to someone else', {
      details: { reason: 'NOT_ASSIGNEE' },
    });
  }

  // ── 06.53 / 06.54 short picks ──

  async reportShort(
    caller: Caller,
    shipmentId: string,
    input: {
      allocationId: string;
      shortQty: number;
      reasonCode: string;
      note?: string | null;
      evidenceKeys?: string[];
    },
  ) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const s = await this.fr.lockShipment(tx, shipmentId);
      if (s === null) throw new NotFoundError('Shipment');
      caller.access.require('inventory.pick', s.warehouseId);
      if (!['ALLOCATED', 'ASSIGNED', 'PICKING'].includes(s.status))
        throw new ConflictError(`A ${s.status} shipment has nothing left to pick`, {
          details: { reason: 'INVALID_STATE' },
        });
      const a = await this.repo.lockAllocation(tx, input.allocationId);
      if (a?.shipmentId !== s.id) throw new NotFoundError('Allocation');
      await this.mayPick(tx, caller, s, a.binId);
      const left = a.status === 'ALLOCATED' ? a.qty - a.pickedQty : 0;
      if (input.shortQty > left)
        throw new ValidationError([
          { path: 'body.shortQty', message: `at most ${String(left)} are still to pick` },
        ]);
      if (await this.repo.openShortPickOfAllocation(tx, a.id))
        throw new ConflictError('A short pick is already open on this line', {
          details: { reason: 'SHORT_PICK_OPEN' },
        });
      const sp = await this.repo.createShortPick(tx, {
        spNo: await this.deps.stockService.nextDocNo(tx, 'SP'),
        warehouseId: s.warehouseId,
        shipmentId: s.id,
        orderId: s.orderId,
        allocationId: a.id,
        lineNo: a.lineNo,
        variantId: a.variantId,
        batchId: a.batchId,
        binId: a.binId,
        expectedQty: left,
        shortQty: input.shortQty,
        reasonCode: input.reasonCode,
        note: input.note ?? null,
        evidenceKeys: input.evidenceKeys ?? [],
        reportedBy: caller.userId,
      });
      await this.deps.shipmentFlow.note(
        tx,
        s,
        'SHORT_PICK_REPORTED',
        actorOf(caller),
        `${sp.spNo}: ${String(input.shortQty)} short`,
      );
      return sp;
    });
    return this.view(row);
  }

  async shortPicks(
    caller: Caller,
    q: { warehouseId?: string; status?: string; shipmentId?: string } & Paging,
  ) {
    const scope = this.deps.fulfilmentQueries.scope(caller, q.warehouseId);
    const after = decodeCursor(q.cursor) as [string, string] | null;
    const rows = await this.repo.shortPicks(scope, {
      ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.shipmentId === undefined ? {} : { shipmentId: q.shipmentId }),
      after,
      limit: q.limit,
    });
    const page = toPageResult(rows, q, (r) => [r.createdAt.toISOString(), r.id]);
    return { ...page, items: await this.views(page.items) };
  }

  /** 06.54 detail: the short pick plus the next FEFO lots (the short bin excluded). */
  async shortPick(caller: Caller, id: string) {
    const sp = await this.repo.shortPick(id);
    if (sp === null) throw new NotFoundError('Short pick');
    caller.access.require('fulfilment.view', sp.warehouseId);
    const [v] = await this.views([sp]);
    const nextFefo =
      sp.status === 'OPEN'
        ? await this.deps.fulfilmentFefo.nextLots(
            sp.shipmentId,
            sp.variantId,
            sp.shortQty,
            sp.binId === null ? [] : [sp.binId],
          )
        : [];
    return { ...v, nextFefo };
  }

  /**
   * Supervisor (not the reporter): the short units go back to AVAILABLE, the bin gets a
   * BIN_LOCATION exception (blocks allocation) and a BIN count, and the line is topped up from the
   * next FEFO lot (or `positionId`; a non-FEFO lot needs `fulfilment.fefo_override`). One tx.
   */
  async reallocate(
    caller: Caller,
    id: string,
    input: { positionId?: string; reason?: string; expectedVersion: number },
  ) {
    const sp0 = await this.repo.shortPick(id);
    if (sp0 === null) throw new NotFoundError('Short pick');
    caller.access.require('fulfilment.supervise', sp0.warehouseId);
    const o = await this.fr.order(sp0.orderId);
    if (o !== null && !o.factsLoaded) await this.deps.fulfilmentSync.loadFacts(o.orderId);
    const row = await this.deps.runInTransaction(async (tx) => {
      const { s, a, sp } = await this.lockShort(tx, caller, id, input.expectedVersion, 'resolve');
      const bin = await this.releaseShort(tx, caller, s, a, sp);
      const fresh = await this.fr.lockShipment(tx, s.id);
      if (fresh === null) throw new NotFoundError('Shipment');
      const r = await this.deps.fulfilmentFefo.reserveInTx(
        tx,
        caller,
        fresh,
        {
          lines: [
            {
              lineNo: sp.lineNo,
              ...(input.positionId === undefined
                ? {}
                : {
                    picks: [
                      {
                        positionId: input.positionId,
                        qty: sp.shortQty,
                        ...(input.reason === undefined ? {} : { overrideReason: input.reason }),
                      },
                    ],
                  }),
            },
          ],
        },
        { topUp: true },
      );
      const done = await this.repo.updateShortPick(tx, sp.id, {
        status: 'REALLOCATED',
        resolvedBy: caller.userId,
        resolvedAt: new Date(),
        resolution: {
          action: 'REALLOCATE',
          allocatedLots: r.allocatedLots,
          short: r.short,
          positionId: input.positionId ?? null,
          reason: input.reason ?? null,
        },
        binExceptionId: bin.binExceptionId,
        countId: bin.countId,
      });
      await this.deps.shipmentFlow.note(
        tx,
        fresh,
        'SHORT_PICK_REALLOCATED',
        actorOf(caller),
        done.spNo,
      );
      await this.audit(tx, caller, 'fulfilment.short_pick_reallocated', done, input.reason ?? null);
      await this.notice(
        tx,
        done,
        'Short pick reallocated',
        r.short.length > 0
          ? 'Only part of it was found; a shortage is open'
          : 'Pick the new lot on your list',
      );
      return done;
    });
    return this.view(row);
  }

  /** Supervisor (not the reporter): stock released + bin blocked + count, then a SHORTAGE exception. */
  async escalate(caller: Caller, id: string, input: { note: string; expectedVersion: number }) {
    const sp0 = await this.repo.shortPick(id);
    if (sp0 === null) throw new NotFoundError('Short pick');
    caller.access.require('fulfilment.supervise', sp0.warehouseId);
    const row = await this.deps.runInTransaction(async (tx) => {
      const { s, a, sp } = await this.lockShort(tx, caller, id, input.expectedVersion, 'resolve');
      const bin = await this.releaseShort(tx, caller, s, a, sp);
      const ex = await this.deps.fulfilmentExceptions.raise(tx, {
        type: 'SHORTAGE',
        cause: 'STOCK_SHORT',
        severity: 'HIGH',
        warehouseId: s.warehouseId,
        orderId: s.orderId,
        shipmentId: s.id,
        variantId: sp.variantId,
        batchId: sp.batchId,
        requiredQty: s.lines.find((l) => l.lineNo === sp.lineNo)?.qty ?? 0,
        impactedQty: sp.shortQty,
        title: `Short pick ${sp.spNo}: ${String(sp.shortQty)} not found`,
        diagnostic: { lineNo: sp.lineNo, shortPickId: sp.id, binId: sp.binId, note: input.note },
        proposal: { action: 'REALLOCATE' },
        dedupeKey: `short:${s.id}:${sp.variantId}`,
        reportedBy: caller.userId,
      });
      const done = await this.repo.updateShortPick(tx, sp.id, {
        status: 'ESCALATED',
        resolvedBy: caller.userId,
        resolvedAt: new Date(),
        resolution: { action: 'ESCALATE', note: input.note },
        binExceptionId: bin.binExceptionId,
        countId: bin.countId,
        exceptionId: ex.id,
      });
      await this.deps.shipmentFlow.note(
        tx,
        s,
        'SHORT_PICK_ESCALATED',
        actorOf(caller),
        `${done.spNo} → ${ex.exNo}`,
      );
      await this.audit(tx, caller, 'fulfilment.short_pick_escalated', done, input.note);
      await this.notice(
        tx,
        done,
        'Short pick escalated',
        'A supervisor raised a shortage; wait for the decision',
      );
      return done;
    });
    return this.view(row);
  }

  /** Withdrawn (found after all): the reporter or a supervisor; no stock change. */
  async cancelShort(
    caller: Caller,
    id: string,
    input: { note?: string | null; expectedVersion: number },
  ) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const { s, sp } = await this.lockShort(tx, caller, id, input.expectedVersion, 'cancel');
      const done = await this.repo.updateShortPick(tx, sp.id, {
        status: 'CANCELLED',
        resolvedBy: caller.userId,
        resolvedAt: new Date(),
        resolution: { action: 'CANCEL', note: input.note ?? null },
      });
      await this.deps.shipmentFlow.note(tx, s, 'SHORT_PICK_CANCELLED', actorOf(caller), done.spNo);
      await this.audit(tx, caller, 'fulfilment.short_pick_cancelled', done, input.note ?? null);
      return done;
    });
    return this.view(row);
  }

  /** Lock order: shipment → allocation → short pick (the scan / report order). */
  private async lockShort(
    tx: Tx,
    caller: Caller,
    id: string,
    expectedVersion: number,
    mode: 'resolve' | 'cancel',
  ) {
    const sp0 = await this.repo.shortPick(id, tx);
    if (sp0 === null) throw new NotFoundError('Short pick');
    const s = await this.fr.lockShipment(tx, sp0.shipmentId);
    if (s === null) throw new NotFoundError('Shipment');
    const a = await this.repo.lockAllocation(tx, sp0.allocationId);
    const sp = await this.repo.lockShortPick(tx, id);
    if (a === null || sp === null) throw new NotFoundError('Short pick');
    if (mode === 'resolve') {
      caller.access.require('fulfilment.supervise', sp.warehouseId);
      if (sp.reportedBy === caller.userId && !isSuperAdmin(caller))
        throw new ConflictError('The reporter cannot resolve their own short pick', {
          details: { reason: 'SAME_USER' },
        });
    } else
      caller.access.require(
        sp.reportedBy === caller.userId ? 'inventory.pick' : 'fulfilment.supervise',
        sp.warehouseId,
      );
    if (sp.status !== 'OPEN')
      throw new ConflictError(`The short pick is ${sp.status}`, {
        details: { reason: 'ALREADY_RESOLVED' },
      });
    if (sp.version !== expectedVersion)
      throw new ConflictError('The short pick changed', {
        details: { reason: 'VERSION_CONFLICT' },
      });
    return { s, a, sp };
  }

  /** The short units leave the line (RESERVED → AVAILABLE); the bin is blocked and counted. */
  private async releaseShort(
    tx: Tx,
    caller: Caller,
    s: ShipmentRow,
    a: AllocationRow,
    sp: ShortPickRow,
  ) {
    const left = a.status === 'ALLOCATED' ? a.qty - a.pickedQty : 0;
    if (sp.shortQty > left)
      throw new ConflictError('The line changed since the report; cancel it and report again', {
        details: { reason: 'STALE_SHORT_PICK' },
      });
    const qty = a.qty - sp.shortQty;
    await this.fr.updateAllocation(
      tx,
      a.id,
      qty > a.pickedQty
        ? { qty }
        : a.pickedQty > 0
          ? { qty, status: 'PICKED' }
          : { status: 'RELEASED', releasedAt: new Date(), releaseReason: `Short pick ${sp.spNo}` },
    );
    await this.deps.shipmentFlow.stock(
      tx,
      s,
      [
        {
          type: 'DEALLOCATE',
          from: 'RESERVED',
          to: 'AVAILABLE',
          qty: sp.shortQty,
          source: { id: a.positionId },
          shipmentId: s.id,
        },
      ],
      'DEALLOCATE',
      actorOf(caller),
      `Short pick ${sp.spNo}`,
    );
    const line = s.lines.find((l) => l.lineNo === a.lineNo);
    if (line !== undefined)
      await this.fr.updateLine(tx, s.id, a.lineNo, {
        allocatedQty: line.allocatedQty - sp.shortQty,
      });
    if (a.binId === null) return { binExceptionId: null, countId: null };
    const binCode =
      (await this.deps.storageService.binLocations([a.binId], tx)).get(a.binId)?.binCode ?? a.binId;
    const ex = await this.deps.fulfilmentExceptions.raise(tx, {
      type: 'BIN_LOCATION',
      severity: 'MEDIUM',
      warehouseId: s.warehouseId,
      binId: a.binId,
      reportedLocation: binCode,
      title: `Bin ${binCode}: short pick ${sp.spNo}`,
      diagnostic: { shortPickId: sp.id, batchId: a.batchId, shortQty: sp.shortQty },
      dedupeKey: `bin:${a.binId}:LOCATION`,
      reportedBy: sp.reportedBy,
    });
    const countId = await this.deps.countsService.requestBinCount(tx, {
      warehouseId: s.warehouseId,
      binId: a.binId,
      binCode,
      remarks: `Short pick ${sp.spNo}`,
      createdBy: caller.userId,
      requestId: caller.requestId,
    });
    return { binExceptionId: ex.id, countId };
  }

  private async notice(tx: Tx, sp: ShortPickRow, title: string, body: string) {
    if (sp.reportedBy === null) return;
    await emitWarehouseEvent(
      tx,
      'warehouse.user_notice.v1',
      {
        userId: sp.reportedBy,
        warehouseId: sp.warehouseId,
        kind: 'SHORT_PICK',
        refNo: sp.spNo,
        title,
        body,
        deepLink: `/picking/short-picks/${sp.id}`,
      },
      sp.id,
    );
  }

  private async audit(
    tx: Tx,
    caller: Caller,
    action: string,
    sp: ShortPickRow,
    reason: string | null,
  ) {
    await this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      {
        action,
        targetType: 'short_pick',
        targetId: sp.id,
        after: { spNo: sp.spNo, status: sp.status, shortQty: sp.shortQty },
        reason,
      },
    );
  }

  private async view(r: ShortPickRow) {
    const [v] = await this.views([r]);
    if (v === undefined) throw new NotFoundError('Short pick');
    return v;
  }

  private async views(rows: readonly ShortPickRow[]) {
    if (rows.length === 0) return [];
    const [variants, batches, bins, ships, names] = await Promise.all([
      this.deps.stockService.variantRows(rows.map((r) => r.variantId)),
      this.deps.stockService.batchRows(rows.map((r) => r.batchId)),
      this.deps.storageService.binLocations(
        rows.flatMap((r) => (r.binId === null ? [] : [r.binId])),
      ),
      this.fr.shipmentsByIds(rows.map((r) => r.shipmentId)),
      this.deps.authClient
        .contacts(
          rows.flatMap((r) => [r.reportedBy, r.resolvedBy].filter((u): u is string => u !== null)),
        )
        .catch(() => new Map<string, { fullName: string | null }>()),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const b = new Map(batches.map((x) => [x.id, x]));
    const sh = new Map(ships.map((x) => [x.id, x]));
    const who = (id: string | null) =>
      id === null ? null : { userId: id, name: names.get(id)?.fullName ?? null };
    return rows.map((r) => ({
      id: r.id,
      spNo: r.spNo,
      status: r.status,
      warehouseId: r.warehouseId,
      shipment: { id: r.shipmentId, shipmentNo: sh.get(r.shipmentId)?.shipmentNo ?? null },
      orderId: r.orderId,
      allocationId: r.allocationId,
      lineNo: r.lineNo,
      variant: {
        id: r.variantId,
        sku: v.get(r.variantId)?.sku ?? null,
        name: v.get(r.variantId)?.name ?? null,
      },
      batch: {
        id: r.batchId,
        batchNo: b.get(r.batchId)?.batchNo ?? null,
        expiryDate: b.get(r.batchId)?.expiryDate ?? null,
      },
      bin: r.binId === null ? null : { id: r.binId, code: bins.get(r.binId)?.binCode ?? null },
      expectedQty: r.expectedQty,
      shortQty: r.shortQty,
      foundQty: r.expectedQty - r.shortQty,
      reasonCode: r.reasonCode,
      note: r.note,
      evidenceKeys: r.evidenceKeys,
      reportedBy: who(r.reportedBy),
      resolvedBy: who(r.resolvedBy),
      resolvedAt: r.resolvedAt,
      resolution: r.resolution,
      binExceptionId: r.binExceptionId,
      countId: r.countId,
      exceptionId: r.exceptionId,
      version: r.version,
      createdAt: r.createdAt,
    }));
  }

  // ── pick lines / pick path ──

  /** Rows in walking order: zone sort order, zone code, bin code; unbinned last. */
  async ordered<T extends PathLine>(rows: readonly T[], tx?: Tx) {
    const locs = await this.deps.storageService.binLocations(
      [...new Set(rows.flatMap((r) => (r.binId === null ? [] : [r.binId])))],
      tx,
    );
    const key = (r: T): [number, string, string] => {
      const l = r.binId === null ? undefined : locs.get(r.binId);
      return l === undefined
        ? [Number.MAX_SAFE_INTEGER, '', '']
        : [l.zoneSortOrder, l.zoneCode, l.binCode];
    };
    const sorted = [...rows].sort((a, b) => {
      const x = key(a);
      const y = key(b);
      return x[0] - y[0] || x[1].localeCompare(y[1]) || x[2].localeCompare(y[2]);
    });
    return { locs, rows: sorted };
  }

  /** Ordered rows grouped into stops (one per bin). */
  async stops<T extends PathLine>(rows: readonly T[]) {
    const { locs, rows: sorted } = await this.ordered(rows);
    const out: {
      seq: number;
      binId: string | null;
      binCode: string | null;
      zone: { id: string; code: string; name: string } | null;
      lines: T[];
    }[] = [];
    for (const r of sorted) {
      const last = out.at(-1);
      if (last?.binId === r.binId) {
        last.lines.push(r);
        continue;
      }
      const l = r.binId === null ? undefined : locs.get(r.binId);
      out.push({
        seq: out.length + 1,
        binId: r.binId,
        binCode: l?.binCode ?? null,
        zone: l === undefined ? null : { id: l.zoneId, code: l.zoneCode, name: l.zoneName },
        lines: [r],
      });
    }
    return out;
  }

  /** 06.M02 a task's lines in walking order (bin, pallet, batch, expiry, quality, image, left to pick). */
  async pickLines(caller: Caller, taskId: string) {
    const t = await this.fr.task(taskId);
    if (t === null) throw new NotFoundError('Task');
    caller.access.require('fulfilment.view', t.warehouseId);
    const plan = await this.deps.fulfilmentControl.pickPlan(caller, t.shipmentId, {
      picker: false,
    });
    const { rows } = await this.ordered(
      plan.lines.map((l) => ({ ...l, binId: l.bin?.id ?? null, remaining: l.qty - l.picked })),
    );
    return {
      taskId: t.id,
      taskNo: t.taskNo,
      status: t.status,
      assigneeUserId: t.assigneeUserId,
      pickBatchId: t.pickBatchId,
      deadlineAt: t.deadlineAt,
      shipmentId: plan.shipmentId,
      shipmentNo: plan.shipmentNo,
      shipmentStatus: plan.status,
      priority: plan.priority,
      holdActive: plan.holdActive,
      lines: rows,
      totals: {
        lines: rows.length,
        units: plan.packs,
        picked: rows.reduce((n, l) => n + l.picked, 0),
      },
    };
  }

  /** 06.51 the shipment's open lines as stops. */
  async pickPath(caller: Caller, shipmentId: string) {
    const plan = await this.deps.fulfilmentControl.pickPlan(caller, shipmentId, { picker: false });
    const open = plan.lines
      .filter((l) => l.qty > l.picked)
      .map((l) => ({
        allocationId: l.allocationId,
        binId: l.bin?.id ?? null,
        sku: l.sku,
        name: l.name,
        batchNo: l.batchNo,
        expiryDate: l.expiryDate,
        pallet: l.pallet,
        remaining: l.qty - l.picked,
      }));
    const stops = await this.stops(open);
    return {
      shipmentId: plan.shipmentId,
      shipmentNo: plan.shipmentNo,
      stopCount: stops.length,
      units: open.reduce((n, l) => n + l.remaining, 0),
      stops,
    };
  }

  /** Floor my-tasks: the first `n` open lines (walking order) per shipment. */
  async firstLines(shipmentIds: readonly string[], n = 3) {
    const out = new Map<
      string,
      {
        allocationId: string;
        binCode: string | null;
        zoneCode: string | null;
        sku: string | null;
        name: string | null;
        imageUrl: string | null;
        batchNo: string | null;
        expiryDate: Date | null;
        pallet: string | null;
        remaining: number;
      }[]
    >();
    const allocs = (await this.repo.openAllocations(shipmentIds)).filter(
      (a) => a.status === 'ALLOCATED' && a.qty > a.pickedQty,
    );
    if (allocs.length === 0) return out;
    const byWh = new Map<string, typeof allocs>();
    for (const a of allocs) byWh.set(a.warehouseId, [...(byWh.get(a.warehouseId) ?? []), a]);
    const [variants, batches, ordered, pallets] = await Promise.all([
      this.deps.stockService.variantRows(allocs.map((a) => a.variantId)),
      this.deps.stockService.batchRows(allocs.map((a) => a.batchId)),
      this.ordered(allocs),
      Promise.all([...byWh].map(([wh, list]) => this.deps.labelsService.palletsOf(wh, list))),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const b = new Map(batches.map((x) => [x.id, x]));
    const pallet = new Map(pallets.flatMap((m) => [...m]));
    for (const a of ordered.rows) {
      const list = out.get(a.shipmentId) ?? [];
      if (list.length >= n) continue;
      const l = a.binId === null ? undefined : ordered.locs.get(a.binId);
      list.push({
        allocationId: a.id,
        binCode: l?.binCode ?? null,
        zoneCode: l?.zoneCode ?? null,
        sku: v.get(a.variantId)?.sku ?? null,
        name: v.get(a.variantId)?.name ?? null,
        imageUrl: v.get(a.variantId)?.imageUrl ?? null,
        batchNo: b.get(a.batchId)?.batchNo ?? null,
        expiryDate: b.get(a.batchId)?.expiryDate ?? null,
        pallet: pallet.get(`${a.batchId}|${a.binId ?? '-'}`) ?? null,
        remaining: a.qty - a.pickedQty,
      });
      out.set(a.shipmentId, list);
    }
    return out;
  }

  // ── 06.01 / 06.30 pick & pack dashboard ──

  async summary(
    caller: Caller,
    warehouseId: string | undefined,
    fresh: boolean,
    range: { from?: string; to?: string } = {},
  ) {
    const q = this.deps.fulfilmentQueries;
    const to = range.to ?? range.from ?? istDay(new Date());
    const from = range.from ?? to;
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
    if (days < 1 || days > 92)
      throw new ValidationError([
        { path: 'querystring.from', message: 'from must be on or before to, at most 92 days' },
      ]);
    const before = (ymd: string, n: number) =>
      new Date(Date.parse(ymd) - n * 86_400_000).toISOString().slice(0, 10);
    return q.cached(caller, `pnp:${from}:${to}`, warehouseId, fresh, async () => {
      const scope = q.scope(caller, warehouseId);
      const day = istDay(new Date());
      const read = this.deps.fulfilmentReadRepository;
      const [counts, daily, openShort, waves, pickers, rows, prior] = await Promise.all([
        read.statusCounts(scope, warehouseId),
        read.daily(scope, warehouseId, day, day),
        this.repo.countShortPicks(scope, warehouseId, 'OPEN'),
        this.repo.activeWaveCount(scope, warehouseId),
        this.repo.activePickers(scope, warehouseId),
        read.daily(scope, warehouseId, from, to),
        read.daily(scope, warehouseId, before(from, days), before(from, 1)),
      ]);
      const total = (list: typeof rows, k: 'itemsPicked' | 'itemsPacked' | 'qcFirst' | 'qcTotal') =>
        list.reduce((x, r) => x + r[k], 0);
      const accuracy = pct(total(rows, 'qcFirst'), total(rows, 'qcTotal'));
      const accuracyBefore = pct(total(prior, 'qcFirst'), total(prior, 'qcTotal'));
      const change = (now: number, was: number) =>
        was === 0 ? null : Math.round(((now - was) / was) * 1000) / 10;
      const n = (st: readonly string[]) =>
        counts.filter((r) => st.includes(r.status)).reduce((x, r) => x + r.n, 0);
      const d = daily[0];
      const ok = d?.scansOk ?? 0;
      const bad = d?.scansBad ?? 0;
      const ppCount = d?.pickToPackCount ?? 0;
      return {
        date: day,
        picking: {
          readyToPick: n(['ALLOCATED']),
          assigned: n(['ASSIGNED']),
          inProgress: n(['PICKING']),
          activePickers: pickers,
          activeWaves: waves,
          openShortPicks: openShort,
        },
        packing: { awaitingPack: n(['PACKING']), inQc: n(['QC']), ready: n(['READY_TO_DISPATCH']) },
        today: {
          itemsPicked: d?.itemsPicked ?? 0,
          itemsPacked: d?.itemsPacked ?? 0,
          scansOk: ok,
          scansBad: bad,
          scanAccuracyPct: pct(ok, ok + bad),
          avgPickToPackMin: ppCount === 0 ? null : Math.round((d?.pickToPackMinSum ?? 0) / ppCount),
          qcFirstPassPct: pct(d?.qcFirst ?? 0, d?.qcTotal ?? 0),
        },
        // D-78 C36: the chosen period (default today) against the one before it.
        from,
        to,
        packingAccuracyPct: accuracy,
        reworks: total(rows, 'qcTotal') - total(rows, 'qcFirst'),
        taskDistribution: [
          { type: 'PICKING', count: n(['ALLOCATED', 'ASSIGNED', 'PICKING']) },
          { type: 'PACKING', count: n(['PACKING']) },
          { type: 'QC', count: n(['QC']) },
          { type: 'READY', count: n(['READY_TO_DISPATCH']) },
        ],
        productivity: rows.map((r) => ({
          bucket: r.day.toISOString().slice(0, 10),
          picked: r.itemsPicked,
          packed: r.itemsPacked,
        })),
        delta: {
          previous: {
            itemsPicked: total(prior, 'itemsPicked'),
            itemsPacked: total(prior, 'itemsPacked'),
            packingAccuracyPct: accuracyBefore,
          },
          changePct: {
            itemsPicked: change(total(rows, 'itemsPicked'), total(prior, 'itemsPicked')),
            itemsPacked: change(total(rows, 'itemsPacked'), total(prior, 'itemsPacked')),
          },
          basis: 'PREVIOUS_PERIOD',
        },
        asOf: new Date().toISOString(),
      };
    });
  }

  /** 06.02 open pick work per zone (lines, units, bins, orders). */
  async byZone(caller: Caller, warehouseId?: string) {
    const scope = this.deps.fulfilmentQueries.scope(caller, warehouseId);
    const rows = await this.repo.openByBin(scope, warehouseId);
    const { locs } = await this.ordered(rows);
    const zones = new Map<
      string,
      {
        zoneId: string | null;
        zoneCode: string | null;
        zoneName: string | null;
        sortOrder: number;
        lines: number;
        units: number;
        bins: Set<string>;
        orders: Set<string>;
      }
    >();
    for (const r of rows) {
      const l = r.binId === null ? undefined : locs.get(r.binId);
      const k = l?.zoneId ?? '-';
      const z = zones.get(k) ?? {
        zoneId: l?.zoneId ?? null,
        zoneCode: l?.zoneCode ?? null,
        zoneName: l?.zoneName ?? null,
        sortOrder: l?.zoneSortOrder ?? Number.MAX_SAFE_INTEGER,
        lines: 0,
        units: 0,
        bins: new Set<string>(),
        orders: new Set<string>(),
      };
      z.lines += r.lines;
      z.units += r.units;
      if (r.binId !== null) z.bins.add(r.binId);
      z.orders.add(r.shipmentId);
      zones.set(k, z);
    }
    return {
      items: [...zones.values()]
        .sort(
          (a, b) => a.sortOrder - b.sortOrder || (a.zoneCode ?? '').localeCompare(b.zoneCode ?? ''),
        )
        .map((z) => ({
          zoneId: z.zoneId,
          zoneCode: z.zoneCode,
          zoneName: z.zoneName,
          lines: z.lines,
          units: z.units,
          bins: z.bins.size,
          orders: z.orders.size,
        })),
      asOf: new Date().toISOString(),
    };
  }

  /** 06.30 scan feed (newest first; cursor = the last `at`). */
  async recentScans(
    caller: Caller,
    q: { warehouseId?: string; stage?: string; cursor?: string; limit: number },
  ) {
    const scope = this.deps.fulfilmentQueries.scope(caller, q.warehouseId);
    const after = decodeCursor(q.cursor);
    const rows = await this.repo.recentScans(scope, {
      ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
      ...(q.stage === undefined ? {} : { stage: q.stage }),
      ...(typeof after?.[0] === 'string' && typeof after[1] === 'string'
        ? { before: [new Date(after[0]), after[1]] as [Date, string] }
        : {}),
      limit: q.limit,
    });
    const page = toPageResult(rows, { limit: q.limit }, (r) => [r.at.toISOString(), r.id]);
    const names = await this.deps.authClient
      .contacts(page.items.flatMap((r) => (r.userId === null ? [] : [r.userId])))
      .catch(() => new Map<string, { fullName: string | null }>());
    return {
      ...page,
      items: page.items.map((r) => ({
        ...r,
        ok: r.result === 'OK',
        user:
          r.userId === null
            ? null
            : { userId: r.userId, name: names.get(r.userId)?.fullName ?? null },
      })),
    };
  }
}
