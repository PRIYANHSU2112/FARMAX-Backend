import { isSuperAdmin } from '@farmx/common/auth';
import type { StatsRange } from '@farmx/common/stats';
import { type ApprovalSla, approvalSlaOf } from '@farmx/common/metrics';
import { ForbiddenError, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import { decodeCursor, encodeCursor, offsetOf } from '../../middleware/paging.js';
import { istToday } from '../../middleware/range.js';
import type { Actor } from '../audit/index.js';
import type { StockMove, UnitLabelRow } from '../stock/index.js';
import { TEMP_ALLOWED } from '../storage/index.js';
import { type CheckedBin, compatError } from './floor.compat.js';
import type { ApprovalRow, FloorTaskCreate, TaskRow } from './floor.repository.js';
import {
  OPEN_STATUSES,
  type Priority,
  type StrategyType,
  TEMP_RANGE,
  type TaskStatus,
  checksOf,
  conflict,
  rankBins,
  stepOf,
  unprocessable,
} from './floor.rules.js';

const actorOf = (c: Caller): Actor => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const ymd = (d: Date | null | undefined) => (d == null ? null : d.toISOString().slice(0, 10));
const left = (t: TaskRow) => t.qty - t.movedQty;
const MOVABLE = new Set(['QC_HOLD', 'AVAILABLE']);

type Deps = Pick<
  Cradle,
  | 'floorRepository'
  | 'floorCompat'
  | 'floorService'
  | 'runInTransaction'
  | 'auditService'
  | 'warehousesService'
  | 'stockService'
  | 'stockBins'
  | 'stockEngine'
  | 'stockUnits'
  | 'stockInbound'
  | 'labelsService'
  | 'storageService'
  | 'authClient'
  | 'fulfilmentFloor'
>;

export interface ScanInput {
  code: string;
  method: 'SCAN' | 'MANUAL';
  reasonCode?: string;
}

/**
 * D-74 W8 put-away (02.13–02.18, 02.68–02.89): tasks come from the GRN (lines without labels) and
 * label completion (labelled lines). Scan items (unit QR / parent label / batch label / GTIN) →
 * suggest → allocate (destination bin locked; capacity counts open allocations) → verify bin →
 * confirm = engine BIN_MOVE dock → bin with the PA ref. A unit is claimed by one open task only.
 */
export class FloorPutaway {
  constructor(private readonly deps: Deps) {}

  private get repo() {
    return this.deps.floorRepository;
  }

  // ── task sources (GRN, label completion, manual) ──

  /**
   * Put-away tasks for a CN in the caller's tx. GRN → lines that get no labels; LABELS → labelled
   * lines; a line already holding a live task is skipped (partial unique). Returns tasks created.
   * D-77 TRANSFER → dock lines of a transfer CN (serialized batches move by bin transfer: their unit
   * labels belong to the source CN).
   */
  async createForReceipt(
    tx: Tx,
    receiptId: string,
    mode: 'GRN' | 'LABELS' | 'TRANSFER',
    actorId: string | null,
    onlyLine?: number,
  ): Promise<number> {
    const d = this.deps;
    const [head] = await d.stockInbound.cnHeads([receiptId], tx);
    if (head?.voidedAt !== null) return 0;
    const lines = (await d.stockInbound.cnLines([receiptId], tx)).filter(
      (l) => onlyLine === undefined || l.lineNo === onlyLine,
    );
    const [labelled, batches, variants] = await Promise.all([
      d.labelsService.labelledLines(receiptId, tx),
      d.stockService.batchRows(
        lines.map((l) => l.batchId),
        tx,
      ),
      d.stockService.variantRows(
        lines.map((l) => l.variantId),
        tx,
      ),
    ]);
    const serialized = new Set(batches.filter((b) => b.serialized).map((b) => b.id));
    const temp = new Map(variants.map((v) => [v.variantId, v.temperatureClass]));
    const rows: FloorTaskCreate[] = [];
    for (const l of lines) {
      const viaLabels = labelled.has(l.lineNo) || serialized.has(l.batchId);
      if ((mode === 'GRN' || mode === 'TRANSFER') && viaLabels) continue;
      if (mode === 'LABELS' && !labelled.has(l.lineNo)) continue;
      const qty = mode === 'TRANSFER' ? (l.binId === null ? l.qty : 0) : (l.grnAcceptedQty ?? l.pendingGrnQty);
      if (qty <= 0) continue;
      rows.push({
        id: uuidv7(),
        taskNo: await d.stockService.nextDocNo(tx, 'PA'),
        kind: 'PUTAWAY',
        warehouseId: head.warehouseId,
        variantId: l.variantId,
        batchId: l.batchId,
        ownerType: l.ownerType,
        vendorId: l.ownerType === 'FARMX' ? null : l.vendorId, // position owner (FARMX stock has no vendor)
        receiptId,
        lineNo: l.lineNo,
        cnNo: head.cnNo,
        sourceBinId: null,
        qty,
        storageClass: temp.get(l.variantId) ?? 'AMB',
        createdBy: actorId,
      });
    }
    return this.repo.createTasks(tx, rows);
  }

  /** Manual (re)creation after a cancel: 409 PUTAWAY_EXISTS while the line has a live task. */
  async create(caller: Caller, input: { receiptId: string; lineNo: number }) {
    const [head] = await this.deps.stockInbound.cnHeads([input.receiptId]);
    if (head === undefined) throw new NotFoundError('Receipt');
    await this.deps.warehousesService.requireVisible(caller, head.warehouseId, 'putaway.assign');
    const id = await this.deps.runInTransaction(async (tx) => {
      const n = await this.createForReceipt(
        tx,
        input.receiptId,
        'GRN',
        caller.userId,
        input.lineNo,
      );
      const live = (await this.repo.tasksOfReceipt(input.receiptId, tx)).find(
        (t) => t.lineNo === input.lineNo && t.status !== 'CANCELLED',
      );
      if (n === 0 || live === undefined)
        throw conflict(
          'PUTAWAY_EXISTS',
          'This CN line already has a put-away task (or nothing left to store)',
          {
            taskNo: live?.taskNo ?? null,
          },
        );
      await this.audit(tx, caller, 'putaway.created', live.id, {
        taskNo: live.taskNo,
        receiptId: input.receiptId,
        lineNo: input.lineNo,
      });
      return live.id;
    });
    return this.detail(caller, id);
  }

  // ── reads ──

  async list(
    caller: Caller,
    f: {
      warehouseId?: string;
      status?: string;
      storageClass?: string;
      receiptId?: string;
      batchNo?: string;
      assigneeId?: string;
      receiptDate?: string;
      cursor?: string;
      limit: number;
      /** D-78 C21: task / CN number, GRN number, numbered page. */
      q?: string;
      grnNo?: string;
      page?: number;
    },
  ) {
    if (f.warehouseId !== undefined) caller.access.require('inventory.view', f.warehouseId);
    const byGrn =
      f.grnNo === undefined ? undefined : await this.deps.stockInbound.receiptByGrnNo(f.grnNo);
    if (byGrn === null || (byGrn !== undefined && f.receiptId !== undefined && f.receiptId !== byGrn))
      return {
        items: [],
        nextCursor: null,
        limit: f.limit,
        ...(f.page === undefined ? {} : { page: f.page, total: 0, totalIsEstimate: false }),
      };
    const offset = offsetOf({ limit: f.limit, ...(f.page === undefined ? {} : { page: f.page }) });
    const batchIds =
      f.batchNo === undefined
        ? undefined
        : await this.deps.stockService.batchIdsByNo(f.batchNo.trim().toUpperCase());
    const day =
      f.receiptDate === undefined ? undefined : new Date(`${f.receiptDate}T00:00:00+05:30`);
    const after = offset === null ? (decodeCursor(f.cursor) as [string, string] | null) : null;
    const scope = caller.access.scope('inventory.view');
    const filter = {
      kind: 'PUTAWAY' as const,
      ...(f.q === undefined ? {} : { q: f.q }),
      ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
      ...(f.status === undefined
        ? {}
        : {
            statuses:
              f.status === 'OPEN_ALL' ? OPEN_STATUSES : (f.status.split(',') as TaskStatus[]),
          }),
      ...(f.storageClass === undefined ? {} : { storageClass: f.storageClass }),
      ...(f.receiptId === undefined && byGrn === undefined
        ? {}
        : { receiptId: f.receiptId ?? byGrn }),
      ...(batchIds === undefined ? {} : { batchIds }),
      ...(f.assigneeId === undefined ? {} : { assigneeId: f.assigneeId }),
      ...(day === undefined ? {} : { from: day, to: new Date(day.getTime() + 86_400_000) }),
    };
    const [rows, total] = await Promise.all([
      this.repo.list(scope, {
        ...filter,
        limit: f.limit,
        ...(after === null ? {} : { after }),
        ...(offset === null ? {} : { offset }),
      }),
      offset === null ? undefined : this.repo.countTasks(scope, filter),
    ]);
    const page = rows.slice(0, f.limit);
    const last = page.at(-1);
    return {
      items: await this.views(page),
      nextCursor:
        offset === null && rows.length > f.limit && last !== undefined
          ? encodeCursor([last.createdAt.toISOString(), last.id])
          : null,
      limit: f.limit,
      ...(f.page === undefined ? {} : { page: f.page }),
      ...(total === undefined
        ? {}
        : { total: Math.min(total, 10_000), totalIsEstimate: total > 10_000 }),
    };
  }

  async summary(caller: Caller, warehouseId?: string) {
    if (warehouseId !== undefined) caller.access.require('inventory.view', warehouseId);
    const scope = caller.access.scope('inventory.view');
    const [s, done] = await Promise.all([
      this.repo.summary(scope, 'PUTAWAY', warehouseId),
      this.repo.doneCounts(scope, 'PUTAWAY', warehouseId, istToday()),
    ]);
    return {
      // D-78 C21: finished today (vs yesterday) and open tasks waiting for approval or past their due time
      completed: done.today,
      delta: {
        previous: done.yesterday,
        changePct:
          done.yesterday === 0
            ? null
            : Math.round(((done.today - done.yesterday) / done.yesterday) * 1000) / 10,
        basis: 'YESTERDAY',
      },
      exceptions: s.exceptions,
      awaiting: s.awaiting,
      coldStorage: s.cold,
      assigned: s.assigned,
      readyToScan: s.ready,
      inProgress: s.inProgress,
      pendingApproval: s.pendingApproval,
    };
  }

  async detail(caller: Caller, id: string) {
    const t = await this.mustTask(caller, id, 'inventory.view');
    const [[view], scans, claims, approvals] = await Promise.all([
      this.views([t]),
      this.repo.scans(t.id, 20),
      this.repo.claimsOf(t.id),
      this.repo.approvalsOf([t.id]),
    ]);
    const step = stepOf(t);
    return {
      ...view,
      temperature: {
        ...(TEMP_RANGE[t.storageClass] ?? { minC: null, maxC: null, label: t.storageClass }),
        liveC: null,
      },
      steps: [
        { step: 'SCAN_ITEMS', label: 'Scan items', done: t.scannedQty >= t.qty },
        { step: 'ALLOCATE_BIN', label: 'Choose bin', done: t.allocatedBinId !== null },
        { step: 'VERIFY_BIN', label: 'Scan bin', done: t.binVerifiedAt !== null },
        { step: 'CONFIRM', label: 'Confirm put-away', done: t.status === 'DONE' },
      ],
      current: step,
      claimedUnits: claims.length,
      scans: scans.map((s) => ({
        at: s.createdAt.toISOString(),
        step: s.step,
        code: s.code,
        method: s.method,
        ok: s.ok,
        reason: s.reason,
        qty: s.qty,
      })),
      approvals: approvals.map(approvalView),
    };
  }

  // ── assign / start / cancel ──

  async assign(
    caller: Caller,
    id: string,
    input: {
      assigneeId?: string;
      priority?: Priority;
      expectedVersion: number;
      /** D-78 C21 */
      dueAt?: string | null;
      note?: string | null;
    },
  ) {
    const t0 = await this.mustTask(caller, id, 'putaway.assign');
    if (input.assigneeId !== undefined && !(await this.isMember(t0.warehouseId, input.assigneeId)))
      throw unprocessable('NOT_A_MEMBER', 'The assignee is not on this warehouse team');
    const stale = await this.deps.floorService.staleMinutes(t0.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockOpen(tx, id, input.expectedVersion);
      const handover =
        input.assigneeId !== undefined &&
        t.assigneeId !== null &&
        t.assigneeId !== input.assigneeId &&
        t.status === 'IN_PROGRESS';
      if (handover && Date.now() - t.updatedAt.getTime() < stale * 60_000)
        throw conflict(
          'TASK_IN_PROGRESS',
          `${t.taskNo} is being worked on; it can be handed over after ${stale} idle minutes`,
        );
      await this.repo.updateTask(tx, t.id, {
        ...(input.priority === undefined ? {} : { priority: input.priority }),
        ...(input.dueAt === undefined
          ? {}
          : { dueAt: input.dueAt === null ? null : new Date(input.dueAt) }),
        ...(input.note === undefined ? {} : { note: input.note === '' ? null : input.note }),
        ...(input.assigneeId === undefined
          ? {}
          : {
              assigneeId: input.assigneeId,
              assignedAt: new Date(),
              // A handed-over task keeps its scans, claims and allocation; the new operator restarts it.
              status: t.status === 'OPEN' || handover ? 'ASSIGNED' : t.status,
            }),
      });
      if (input.assigneeId !== undefined && input.assigneeId !== caller.userId)
        await emitWarehouseEvent(
          tx,
          'warehouse.user_notice.v1',
          {
            userId: input.assigneeId,
            warehouseId: t.warehouseId,
            kind: 'TASK_ASSIGNED',
            refNo: t.taskNo,
            title: `Put-away ${t.taskNo} assigned to you`,
            body: `${t.qty} units${t.cnNo === null ? '' : ` from ${t.cnNo}`}`,
            deepLink: `/putaway/tasks/${t.id}`,
          },
          caller.requestId,
        );
      await this.audit(tx, caller, 'putaway.assigned', t.id, {
        assigneeId: input.assigneeId ?? t.assigneeId,
        priority: input.priority ?? t.priority,
        ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
        ...(input.note === undefined ? {} : { note: input.note }),
      });
    });
    return this.detail(caller, id);
  }

  async start(caller: Caller, id: string) {
    await this.mustTask(caller, id, 'inventory.receive');
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockOpen(tx, id);
      if (t.assigneeId !== null && t.assigneeId !== caller.userId)
        throw conflict('TASK_TAKEN', `${t.taskNo} is assigned to another operator`);
      if (t.status === 'PENDING_APPROVAL')
        throw conflict('APPROVAL_PENDING', `${t.taskNo} waits for an approval`);
      await this.repo.updateTask(tx, t.id, {
        status: 'IN_PROGRESS',
        assigneeId: caller.userId,
        assignedAt: t.assignedAt ?? new Date(),
        startedAt: t.startedAt ?? new Date(),
      });
      await this.audit(tx, caller, 'putaway.started', t.id, { taskNo: t.taskNo });
    });
    return this.detail(caller, id);
  }

  async cancel(caller: Caller, id: string, reason: string) {
    await this.mustTask(caller, id, 'putaway.assign');
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockOpen(tx, id);
      await this.repo.releaseClaims(tx, t.id);
      const pending = await this.repo.pendingApprovalOf(t.id, tx);
      if (pending !== null)
        await this.repo.updateApproval(tx, pending.id, {
          status: 'CANCELLED',
          decidedAt: new Date(),
        });
      await this.repo.updateTask(tx, t.id, {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: caller.userId,
        cancelReason: reason,
        allocatedQty: 0,
        allocatedBinId: null,
      });
      await this.audit(tx, caller, 'putaway.cancelled', t.id, { taskNo: t.taskNo }, reason);
    });
    return this.detail(caller, id);
  }

  // ── scan items (02.14 / 02.70–02.72) ──

  async scan(caller: Caller, id: string, input: ScanInput) {
    const t = await this.mustTask(caller, id, 'inventory.receive');
    this.assertMine(caller, t);
    const code = input.code.trim().toUpperCase();
    const [batch] = await this.deps.stockService.batchRows([t.batchId]);
    if (batch === undefined) throw new NotFoundError('Batch');
    const refuse = async (reason: string, message: string, extra: Record<string, unknown> = {}) => {
      await this.repo.insertScan(null, {
        taskId: t.id,
        step: 'ITEM',
        code,
        method: input.method,
        reasonCode: input.reasonCode ?? null,
        ok: false,
        reason,
        userId: caller.userId,
      });
      return unprocessable('QR_MISMATCH', message, { mismatch: reason, ...extra });
    };
    let codes: string[] = [];
    let kind: 'UNIT' | 'PARENT' | 'BATCH' = 'BATCH';
    if (batch.serialized) {
      const parent = await this.deps.labelsService.parentUnits(code);
      const units: UnitLabelRow[] = parent?.units ?? (await this.deps.stockUnits.byCodes([code]));
      if (units.length === 0) throw await refuse('UNKNOWN', `${code} is not a unit or carton QR`);
      kind = parent === null ? 'UNIT' : 'PARENT';
      const receipts = await this.deps.labelsService.jobReceipts(
        units.flatMap((u) => (u.labelJobId === null ? [] : [u.labelJobId])),
      );
      for (const u of units) {
        if (u.batchId !== t.batchId)
          throw await refuse('WRONG_BATCH', `${u.qrCode} belongs to another batch`);
        if (u.warehouseId !== t.warehouseId || u.binId !== t.sourceBinId || !MOVABLE.has(u.status))
          throw await refuse('ALREADY_STORED', `${u.qrCode} is not waiting on the dock`);
        const rc = u.labelJobId === null ? undefined : receipts.get(u.labelJobId);
        if (rc !== undefined && rc !== t.receiptId)
          throw await refuse('WRONG_RECEIPT', `${u.qrCode} came in on another consignment`);
      }
      codes = units.map((u) => u.qrCode);
    } else if (code !== batch.batchNo.toUpperCase()) {
      const hit = await this.deps.labelsService.resolve(caller, code).catch(() => null);
      if (hit === null) throw await refuse('UNKNOWN', `${code} is not a known label or barcode`);
      // GS1 carries the batch as text (batchId null): compare it too.
      const gs1Batch = 'batchNo' in hit ? (hit.batchNo ?? null) : null;
      if (
        hit.variantId !== t.variantId ||
        (hit.batchId !== null && hit.batchId !== t.batchId) ||
        (gs1Batch !== null && gs1Batch.toUpperCase() !== batch.batchNo.toUpperCase())
      )
        throw await refuse('WRONG_BATCH', `${code} is another product or batch`);
    }
    const res = await this.deps.runInTransaction(async (tx) => {
      const x = await this.lockOpen(tx, id);
      if (x.status !== 'IN_PROGRESS') throw conflict('TASK_NOT_STARTED', `Start ${x.taskNo} first`);
      let added = left(x) - x.scannedQty;
      if (codes.length > 0) {
        const c = await this.repo.claim(tx, x.id, codes);
        const other = c.others[0];
        if (other !== undefined) {
          const owner = await this.repo.task(other.taskId, tx);
          throw conflict(
            'UNIT_CLAIMED',
            `${other.unitCode} is on ${owner?.taskNo ?? 'another task'}`,
            { unitCode: other.unitCode, taskNo: owner?.taskNo ?? null },
          );
        }
        added = c.fresh.length;
        if (x.scannedQty + added > left(x))
          throw unprocessable('QR_MISMATCH', 'More units scanned than the task holds', {
            mismatch: 'EXCESS',
          });
      }
      const scannedQty = x.scannedQty + added;
      await this.repo.updateTask(tx, x.id, { scannedQty });
      await this.repo.insertScan(tx, {
        taskId: x.id,
        step: 'ITEM',
        code,
        method: input.method,
        reasonCode: input.reasonCode ?? null,
        kind,
        qty: added,
        ok: true,
        userId: caller.userId,
      });
      return { scannedQty, remaining: left(x) - scannedQty, added };
    });
    return {
      ...res,
      kind,
      batch: { id: batch.id, no: batch.batchNo, expiry: ymd(batch.expiryDate) },
    };
  }

  // ── suggest / bins / allocate (02.15, 02.73) ──

  private async ranked(t: TaskRow, tx?: Tx) {
    const [checked, rules] = await Promise.all([
      this.deps.floorCompat.check(
        {
          warehouseId: t.warehouseId,
          variantId: t.variantId,
          batchId: t.batchId,
          qty: left(t),
          intent: 'STORE',
          binIds: null,
          exceptTaskId: t.id,
        },
        tx,
      ),
      this.deps.floorService.strategyRules(t.warehouseId),
    ]);
    const ok = checked.bins.filter((b) => b.result.ok);
    const ranked = rankBins(
      ok.map((b) => ({
        id: b.row.id,
        code: b.row.code,
        fixedVariantId: b.row.fixedVariantId,
        zoneTemperatureClass: b.row.rack.zone.temperatureClass,
        zoneCategoryIds: b.zoneCategoryIds,
        level: b.row.level,
        position: b.row.position,
        usedUnits: b.use.units,
        variants: b.use.variants,
        batches: b.use.batches,
        checked: b,
      })),
      {
        variantId: t.variantId,
        batchId: t.batchId,
        temperatureClass: checked.item.temperatureClass,
        categoryPath: checked.item.categoryPath,
      },
      rules,
    );
    return {
      item: checked.item,
      all: checked.bins,
      ranked: ranked.map((r) => ({ bin: r.bin.checked, decidedBy: r.decidedBy })),
    };
  }

  async suggest(caller: Caller, id: string) {
    const t = await this.mustTask(caller, id, 'inventory.receive');
    const r = await this.ranked(t);
    const top = r.ranked[0];
    if (top === undefined)
      throw conflict(
        'NO_COMPATIBLE_BIN',
        'No bin can take this stock now; raise a bin exception or free space',
      );
    return this.binOffer(t, top.bin, top.decidedBy, r.item.temperatureClass);
  }

  async bins(caller: Caller, id: string, limit: number) {
    const t = await this.mustTask(caller, id, 'inventory.receive');
    const r = await this.ranked(t);
    return r.ranked
      .slice(0, limit)
      .map((x, i) => ({
        rank: i + 1,
        ...this.binOffer(t, x.bin, x.decidedBy, r.item.temperatureClass),
      }));
  }

  private binOffer(t: TaskRow, b: CheckedBin, decidedBy: StrategyType | null, temp: string) {
    const z = b.row.rack.zone;
    const max = b.result.max;
    return {
      bin: {
        id: b.row.id,
        code: b.row.code,
        path: `${z.name} › ${b.row.rack.code} › ${b.row.code}`,
        binType: b.row.binType,
        zone: { id: z.id, code: z.code, name: z.name, temperatureClass: z.temperatureClass },
      },
      checks: checksOf(b.result),
      before: {
        units: b.compat.used.units,
        kg: round(b.compat.used.kg, 2),
        m3: round(b.compat.used.m3, 3),
      },
      after: {
        units: b.result.after.units,
        kg: b.result.after.kg === null ? null : round(b.result.after.kg, 2),
        m3: b.result.after.m3 === null ? null : round(b.result.after.m3, 3),
      },
      max,
      occupiedPctAfter: b.fillPctAfter,
      strategy: decidedBy,
      availableBefore: max.units === null ? null : max.units - b.compat.used.units,
      required: left(t),
      remainingAfter: max.units === null ? null : max.units - b.result.after.units,
      tempAllowed: TEMP_ALLOWED[temp] ?? [temp],
    };
  }

  /** Allocate the suggested bin (any other bin needs an approved override: 409 APPROVAL_REQUIRED). */
  async allocate(caller: Caller, id: string, binId: string) {
    const t0 = await this.mustTask(caller, id, 'inventory.receive');
    this.assertMine(caller, t0);
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockOpen(tx, id);
      if (t.status !== 'IN_PROGRESS') throw conflict('TASK_NOT_STARTED', `Start ${t.taskNo} first`);
      await this.deps.storageService.lockBins(tx, [binId], 'UPDATE');
      const r = await this.ranked(t, tx);
      const target = r.all.find((b) => b.row.id === binId);
      if (target === undefined) throw new NotFoundError('Bin');
      if (!target.result.ok) throw compatError(target);
      const top = r.ranked[0]?.bin.row.id;
      if (top !== binId)
        throw conflict(
          'APPROVAL_REQUIRED',
          'This is not the suggested bin; request an override approval',
          { suggestedBinId: top ?? null },
        );
      await this.repo.updateTask(tx, t.id, {
        allocatedBinId: binId,
        allocatedQty: left(t),
        binVerifiedAt: null,
        usedAlternate: false,
      });
      await this.audit(tx, caller, 'putaway.allocated', t.id, { binId, qty: left(t) });
    });
    return this.detail(caller, id);
  }

  // ── override / deviation approvals (02.74–02.77) ──

  async requestApproval(
    caller: Caller,
    id: string,
    input: { type: 'OVERRIDE' | 'DEVIATION'; binId: string; reasonCode: string; note?: string },
  ) {
    const t0 = await this.mustTask(caller, id, 'inventory.receive');
    this.assertMine(caller, t0);
    const approvalId = await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockOpen(tx, id);
      if (t.status !== 'IN_PROGRESS') throw conflict('TASK_NOT_STARTED', `Start ${t.taskNo} first`);
      await this.deps.storageService.lockBins(tx, [input.binId], 'UPDATE');
      await this.deps.floorCompat.require(
        {
          warehouseId: t.warehouseId,
          variantId: t.variantId,
          batchId: t.batchId,
          qty: left(t),
          intent: 'STORE',
          binId: input.binId,
          exceptTaskId: t.id,
        },
        tx,
      );
      const a = await this.repo.createApproval(tx, {
        approvalNo: await this.deps.stockService.nextDocNo(tx, 'OVR'),
        taskId: t.id,
        warehouseId: t.warehouseId,
        type: input.type,
        binId: input.binId,
        reasonCode: input.reasonCode,
        note: input.note ?? null,
        requestedBy: caller.userId,
      });
      await this.repo.updateTask(tx, t.id, { status: 'PENDING_APPROVAL', approvalId: a.id });
      await this.audit(
        tx,
        caller,
        'putaway.approval_requested',
        t.id,
        { approvalNo: a.approvalNo, binId: input.binId, type: input.type },
        input.note ?? null,
      );
      return a.id;
    });
    return this.approval(caller, approvalId);
  }

  /** D-76 #74: put-away overrides waiting for a manager (one working day). */
  approvalSla(caller: Caller, range: StatsRange, holidays?: string): Promise<ApprovalSla> {
    const scope = caller.access.scope('inventory.view');
    return approvalSlaOf(range, (gte, lt) => this.repo.approvalSlaRows(scope, gte, lt), holidays);
  }

  async approvals(
    caller: Caller,
    f: { warehouseId?: string; status?: string; cursor?: string; limit: number },
  ) {
    if (f.warehouseId !== undefined) caller.access.require('inventory.view', f.warehouseId);
    const after = decodeCursor(f.cursor) as [string, string] | null;
    const rows = await this.repo.approvals(caller.access.scope('inventory.view'), {
      limit: f.limit,
      ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
      ...(f.status === undefined ? {} : { status: f.status }),
      ...(after === null ? {} : { after }),
    });
    const page = rows.slice(0, f.limit);
    const last = page.at(-1);
    return {
      items: await this.approvalViews(page),
      nextCursor:
        rows.length > f.limit && last !== undefined
          ? encodeCursor([last.createdAt.toISOString(), last.id])
          : null,
      limit: f.limit,
    };
  }

  async approval(caller: Caller, id: string) {
    const a = await this.repo.approval(id);
    if (a === null || !caller.access.can('inventory.view', a.warehouseId))
      throw new NotFoundError('Approval');
    const [v] = await this.approvalViews([a]);
    return v;
  }

  async decide(caller: Caller, id: string, approve: boolean, note?: string) {
    const a0 = await this.repo.approval(id);
    if (a0 === null || !caller.access.can('inventory.view', a0.warehouseId))
      throw new NotFoundError('Approval');
    caller.access.require('putaway.approve', a0.warehouseId);
    if (a0.requestedBy === caller.userId && !isSuperAdmin(caller))
      throw new ForbiddenError('The requester cannot decide their own override', {
        details: { reason: 'SOD_VIOLATION' },
      });
    await this.deps.runInTransaction(async (tx) => {
      const a = await this.repo.lockApproval(tx, id);
      if (a === null) throw new NotFoundError('Approval');
      if (a.status !== 'PENDING')
        throw conflict('ALREADY_DECIDED', `${a.approvalNo} is ${a.status}`);
      const t = await this.repo.lockTask(tx, a.taskId);
      if (t?.status !== 'PENDING_APPROVAL')
        throw conflict('TASK_NOT_WAITING', 'The task no longer waits for this approval');
      if (approve) {
        await this.deps.storageService.lockBins(tx, [a.binId], 'UPDATE');
        await this.deps.floorCompat.require(
          {
            warehouseId: t.warehouseId,
            variantId: t.variantId,
            batchId: t.batchId,
            qty: left(t),
            intent: 'STORE',
            binId: a.binId,
            exceptTaskId: t.id,
          },
          tx,
        );
      }
      await this.repo.updateApproval(tx, a.id, {
        status: approve ? 'APPROVED' : 'REJECTED',
        decidedBy: caller.userId,
        decidedAt: new Date(),
        decisionNote: note ?? null,
      });
      await this.repo.updateTask(tx, t.id, {
        status: 'IN_PROGRESS',
        allocatedBinId: approve ? a.binId : null,
        allocatedQty: approve ? left(t) : 0,
        usedAlternate: approve,
        binVerifiedAt: null,
      });
      await emitWarehouseEvent(
        tx,
        'warehouse.user_notice.v1',
        {
          userId: a.requestedBy,
          warehouseId: a.warehouseId,
          kind: 'OVERRIDE_DECIDED',
          refNo: a.approvalNo,
          title: `${a.approvalNo} ${approve ? 'approved' : 'rejected'}`,
          body: approve
            ? `Store ${t.taskNo} in the approved bin`
            : `Choose another bin for ${t.taskNo}${note === undefined ? '' : `: ${note}`}`,
          deepLink: `/putaway/tasks/${t.id}`,
        },
        caller.requestId,
      );
      await this.audit(
        tx,
        caller,
        approve ? 'putaway.approval_approved' : 'putaway.approval_rejected',
        t.id,
        { approvalNo: a.approvalNo, binId: a.binId },
        note ?? null,
      );
    });
    return this.approval(caller, id);
  }

  // ── verify bin / preview / confirm (02.16–02.18, 02.76–02.85) ──

  async verifyBin(
    caller: Caller,
    id: string,
    input: { binCode: string; method: 'SCAN' | 'MANUAL'; reasonCode?: string },
  ) {
    const t = await this.mustTask(caller, id, 'inventory.receive');
    this.assertMine(caller, t);
    if (t.allocatedBinId === null) throw conflict('NO_BIN_ALLOCATED', 'Choose a bin first');
    const code = input.binCode.trim().toUpperCase();
    const actual = await this.deps.storageService.binByCode(t.warehouseId, code);
    const ok = actual === t.allocatedBinId;
    const scan = {
      taskId: t.id,
      step: 'BIN',
      code,
      method: input.method,
      reasonCode: input.reasonCode ?? null,
      kind: 'BIN',
      ok,
      userId: caller.userId,
    };
    if (!ok) {
      await this.repo.insertScan(null, {
        ...scan,
        reason: actual === null ? 'UNKNOWN_BIN' : 'BIN_MISMATCH',
      });
      const [expected] = await this.deps.storageService.compatBins(t.warehouseId, [
        t.allocatedBinId,
      ]);
      const reasons =
        actual === null
          ? []
          : ((
              await this.deps.floorCompat.check({
                warehouseId: t.warehouseId,
                variantId: t.variantId,
                batchId: t.batchId,
                qty: left(t),
                intent: 'STORE',
                binIds: [actual],
                exceptTaskId: t.id,
              })
            ).bins[0]?.result.reasons ?? []);
      throw unprocessable(
        'BIN_MISMATCH',
        `Scanned ${code}; this task goes to ${expected?.code ?? 'another bin'}`,
        { expected: expected?.code ?? null, actual: code, reasons },
      );
    }
    await this.deps.runInTransaction(async (tx) => {
      const x = await this.lockOpen(tx, id);
      if (x.allocatedBinId !== actual)
        throw conflict('BIN_CHANGED', 'The allocated bin changed; reload the task');
      await this.repo.updateTask(tx, x.id, { binVerifiedAt: new Date() });
      await this.repo.insertScan(tx, scan);
    });
    return this.detail(caller, id);
  }

  async preview(caller: Caller, id: string) {
    const t = await this.mustTask(caller, id, 'inventory.receive');
    if (t.allocatedBinId === null) throw conflict('NO_BIN_ALLOCATED', 'Choose a bin first');
    const [bins, src, inBin] = await Promise.all([
      this.deps.storageService.compatBins(t.warehouseId, [t.allocatedBinId]),
      this.deps.stockBins.at(t.warehouseId, t.batchId, t.sourceBinId),
      this.deps.stockBins.at(t.warehouseId, t.batchId, t.allocatedBinId),
    ]);
    const use = (await this.deps.stockBins.use([t.allocatedBinId])).get(t.allocatedBinId);
    const own = src.filter((p) => p.ownerType === t.ownerType && p.vendorId === t.vendorId);
    const qc = Math.min(
      left(t),
      own.reduce((s, p) => s + p.qcHold, 0),
    );
    const released = inBin.reduce((s, p) => s + p.available, 0);
    return {
      bin: { id: t.allocatedBinId, code: bins[0]?.code ?? null },
      qty: left(t),
      binUsedBefore: use?.units ?? 0,
      binUsedAfter: (use?.units ?? 0) + left(t),
      maxUnits: bins[0]?.maxUnits ?? null,
      onQcHold: qc,
      releasedInBin: released,
      availableAfterQc: released + left(t),
      statusAfter: qc > 0 ? 'QC_HOLD' : 'AVAILABLE',
    };
  }

  async confirm(caller: Caller, id: string, input: { expectedVersion: number }, key: string) {
    const prior = await this.repo.byKey('confirmKey', key);
    if (prior !== null) return this.confirmView(caller, prior);
    const t0 = await this.mustTask(caller, id, 'inventory.receive');
    this.assertMine(caller, t0);
    const failed = await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockOpen(tx, id, input.expectedVersion);
      if (t.status !== 'IN_PROGRESS') throw conflict('TASK_NOT_STARTED', `Start ${t.taskNo} first`);
      if (t.scannedQty < left(t))
        throw conflict('ITEMS_NOT_SCANNED', `Scan all ${left(t)} units first`, {
          scannedQty: t.scannedQty,
        });
      const binId = t.allocatedBinId;
      if (binId === null || t.binVerifiedAt === null)
        throw conflict('BIN_NOT_VERIFIED', 'Scan the bin first');
      await this.deps.storageService.lockBins(tx, [binId], 'UPDATE');
      const { bins } = await this.deps.floorCompat.check(
        {
          warehouseId: t.warehouseId,
          variantId: t.variantId,
          batchId: t.batchId,
          qty: left(t),
          intent: 'STORE',
          binIds: [binId],
          exceptTaskId: t.id,
        },
        tx,
      );
      const b = bins[0];
      if (b === undefined) throw new NotFoundError('Bin');
      if (!b.result.ok) return b;
      const moves = await this.moves(tx, t, binId);
      await this.deps.stockEngine.apply(tx, moves, {
        commandId: uuidv7(),
        kind: 'BIN_MOVE',
        refType: 'PUTAWAY',
        refId: t.id,
        refNo: t.taskNo,
        reason: null,
        actorUserId: caller.userId,
        requestId: caller.requestId,
        enforce: 'none',
      });
      await this.repo.releaseClaims(tx, t.id);
      const doneAt = new Date();
      const cn =
        t.receiptId === null
          ? undefined
          : (await this.deps.stockInbound.cnHeads([t.receiptId], tx))[0];
      if (cn !== undefined)
        await this.deps.fulfilmentFloor.noteDockToStock(tx, t.warehouseId, cn.receivedAt, doneAt);
      await this.repo.updateTask(tx, t.id, {
        status: 'DONE',
        movedQty: t.qty,
        allocatedQty: 0,
        completedAt: doneAt,
        completedBy: caller.userId,
        confirmKey: key,
      });
      await this.audit(tx, caller, 'putaway.confirmed', t.id, {
        taskNo: t.taskNo,
        binId,
        qty: left(t),
        moves: moves.map((m) => ({ status: m.from, qty: m.qty })),
      });
      return null;
    });
    if (failed !== null) {
      // The bin no longer fits (rules / space changed): free it so the operator picks another (422 / 409).
      await this.deps.runInTransaction(async (tx) => {
        const t = await this.lockOpen(tx, id);
        await this.repo.updateTask(tx, t.id, {
          allocatedBinId: null,
          allocatedQty: 0,
          binVerifiedAt: null,
        });
        await this.audit(tx, caller, 'putaway.allocation_dropped', t.id, {
          binId: failed.row.id,
          reasons: failed.result.reasons,
        });
      });
      throw compatError(failed);
    }
    const done = await this.repo.task(id);
    if (done === null) throw new NotFoundError('Put-away task');
    return this.confirmView(caller, done);
  }

  /** Dock → bin moves: claimed unit QR by status (serialized), else QC_HOLD first then AVAILABLE. */
  private async moves(tx: Tx, t: TaskRow, binId: string): Promise<StockMove[]> {
    const qty = left(t);
    const pos = (
      await this.deps.stockBins.lockAt(tx, t.warehouseId, t.batchId, t.sourceBinId)
    ).find((p) => p.ownerType === t.ownerType && p.vendorId === t.vendorId);
    if (pos === undefined)
      throw conflict('INSUFFICIENT_STOCK', 'The stock is no longer on the dock', { available: 0 });
    const target = {
      warehouseId: t.warehouseId,
      variantId: t.variantId,
      batchId: t.batchId,
      binId,
      ownerType: t.ownerType,
      vendorId: t.vendorId,
    };
    const base = { type: 'BIN_MOVE' as const, source: { id: pos.id }, target };
    const codes = await this.repo.claimsOf(t.id, tx);
    if (codes.length > 0) {
      const units = await this.deps.stockUnits.byCodes(codes, tx);
      const by = new Map<string, string[]>();
      for (const u of units) by.set(u.status, [...(by.get(u.status) ?? []), u.qrCode]);
      if (units.length !== qty || [...by.keys()].some((s) => !MOVABLE.has(s)))
        throw conflict('UNIT_MISMATCH', 'Some scanned units moved meanwhile; rescan the task');
      return [...by].map(([status, list]) => ({
        ...base,
        from: status as 'QC_HOLD',
        to: status as 'QC_HOLD',
        qty: list.length,
        unitCodes: list,
      }));
    }
    const qc = Math.min(qty, pos.qcHold);
    const av = qty - qc;
    if (av > pos.available)
      throw conflict(
        'INSUFFICIENT_STOCK',
        `Only ${pos.qcHold + pos.available} units are on the dock`,
        { available: pos.qcHold + pos.available },
      );
    return [
      ...(qc > 0 ? [{ ...base, from: 'QC_HOLD' as const, to: 'QC_HOLD' as const, qty: qc }] : []),
      ...(av > 0
        ? [{ ...base, from: 'AVAILABLE' as const, to: 'AVAILABLE' as const, qty: av }]
        : []),
    ];
  }

  private async confirmView(caller: Caller, t: TaskRow) {
    if (!caller.access.can('inventory.view', t.warehouseId))
      throw new NotFoundError('Put-away task');
    const [bin] =
      t.allocatedBinId === null
        ? []
        : await this.deps.storageService.compatBins(t.warehouseId, [t.allocatedBinId]);
    const pos =
      t.allocatedBinId === null
        ? []
        : await this.deps.stockBins.at(t.warehouseId, t.batchId, t.allocatedBinId);
    const qc = pos.reduce((s, p) => s + p.qcHold, 0);
    const av = pos.reduce((s, p) => s + p.available, 0);
    return {
      taskId: t.id,
      taskNo: t.taskNo,
      status: t.status,
      at: t.completedAt?.toISOString() ?? null,
      binId: t.allocatedBinId,
      binCode: bin?.code ?? null,
      qty: t.movedQty,
      qualityStatus: qc > 0 && av > 0 ? 'MIXED' : qc > 0 ? 'QC_HOLD' : 'AVAILABLE',
      usedAlternate: t.usedAlternate,
    };
  }

  // ── helpers ──

  private async mustTask(caller: Caller, id: string, key: string): Promise<TaskRow> {
    const t = await this.repo.task(id);
    if (t?.kind !== 'PUTAWAY' || !caller.access.can('inventory.view', t.warehouseId))
      throw new NotFoundError('Put-away task');
    caller.access.require(key, t.warehouseId);
    return t;
  }

  private async lockOpen(tx: Tx, id: string, expectedVersion?: number): Promise<TaskRow> {
    const t = await this.repo.lockTask(tx, id);
    if (t === null) throw new NotFoundError('Floor task');
    if (expectedVersion !== undefined && t.version !== expectedVersion)
      throw conflict('VERSION_CONFLICT', `${t.taskNo} changed meanwhile; reload it`, {
        version: t.version,
      });
    if (t.status === 'DONE' || t.status === 'CANCELLED')
      throw conflict('TASK_CLOSED', `${t.taskNo} is ${t.status}`);
    return t;
  }

  private assertMine(caller: Caller, t: TaskRow) {
    if (t.assigneeId !== null && t.assigneeId !== caller.userId)
      throw conflict('TASK_TAKEN', `${t.taskNo} is assigned to another operator`);
  }

  private async isMember(warehouseId: string, userId: string): Promise<boolean> {
    return (await this.deps.authClient.scopeMembers(warehouseId)).some((m) => m.userId === userId);
  }

  async views(rows: readonly TaskRow[]) {
    if (rows.length === 0) return [];
    const binIds = rows.flatMap((r) =>
      [r.allocatedBinId, r.sourceBinId, r.destBinId].filter((x): x is string => x !== null),
    );
    const [heads, variants, batches, bins, names] = await Promise.all([
      this.deps.stockInbound.cnHeads([
        ...new Set(rows.flatMap((r) => (r.receiptId === null ? [] : [r.receiptId]))),
      ]),
      this.deps.stockService.variantRows(rows.map((r) => r.variantId)),
      this.deps.stockService.batchRows(rows.map((r) => r.batchId)),
      this.deps.storageService.binLocations([...new Set(binIds)]),
      this.deps.authClient
        .contacts([...new Set(rows.flatMap((r) => (r.assigneeId === null ? [] : [r.assigneeId])))])
        .catch(() => new Map<string, { fullName: string }>()),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const b = new Map(batches.map((x) => [x.id, x]));
    const grn = new Map(heads.map((h) => [h.id, h.grnNo]));
    const binOf = (id: string | null) =>
      id === null ? null : { id, code: bins.get(id)?.binCode ?? null };
    return rows.map((r) => {
      const p = v.get(r.variantId);
      const bt = b.get(r.batchId);
      return {
        id: r.id,
        taskNo: r.taskNo,
        kind: r.kind,
        warehouseId: r.warehouseId,
        cnNo: r.cnNo,
        grnNo: r.receiptId === null ? null : (grn.get(r.receiptId) ?? null),
        dueAt: r.dueAt?.toISOString() ?? null,
        overdue: r.dueAt !== null && r.completedAt === null && r.dueAt.getTime() < Date.now(),
        note: r.note,
        receiptId: r.receiptId,
        lineNo: r.lineNo,
        product: {
          variantId: r.variantId,
          sku: p?.sku ?? null,
          name: p?.name ?? null,
          packLabel: p?.packLabel ?? null,
          imageUrl: p?.imageUrl ?? null,
        },
        batch: { id: r.batchId, batchNo: bt?.batchNo ?? null, expiry: ymd(bt?.expiryDate) },
        qty: r.qty,
        scannedQty: r.scannedQty,
        movedQty: r.movedQty,
        storageClass: r.storageClass,
        coldChain: r.storageClass.startsWith('CC'),
        priority: r.priority,
        status: r.status,
        stepLabel: stepOf(r).label,
        assignee:
          r.assigneeId === null
            ? null
            : { id: r.assigneeId, name: names.get(r.assigneeId)?.fullName ?? null },
        sourceBin: binOf(r.sourceBinId),
        destBin: binOf(r.destBinId),
        allocatedBin: binOf(r.allocatedBinId),
        usedAlternate: r.usedAlternate,
        binVerified: r.binVerifiedAt !== null,
        createdAt: r.createdAt.toISOString(),
        startedAt: r.startedAt?.toISOString() ?? null,
        completedAt: r.completedAt?.toISOString() ?? null,
        version: r.version,
      };
    });
  }

  private async approvalViews(rows: readonly ApprovalRow[]) {
    const [tasks, bins] = await Promise.all([
      Promise.all([...new Set(rows.map((r) => r.taskId))].map((id) => this.repo.task(id))),
      this.deps.storageService.binLocations([...new Set(rows.map((r) => r.binId))]),
    ]);
    const t = new Map(tasks.flatMap((x) => (x === null ? [] : [[x.id, x] as const])));
    return rows.map((a) => ({
      ...approvalView(a),
      task: {
        id: a.taskId,
        taskNo: t.get(a.taskId)?.taskNo ?? null,
        qty: t.get(a.taskId)?.qty ?? null,
      },
      bin: {
        id: a.binId,
        code: bins.get(a.binId)?.binCode ?? null,
        zone: bins.get(a.binId)?.zoneName ?? null,
      },
      approverPermission: 'putaway.approve',
    }));
  }

  private audit(
    tx: Tx,
    caller: Caller,
    action: string,
    targetId: string,
    after: object | null,
    reason: string | null = null,
  ) {
    return this.deps.auditService.record(tx, actorOf(caller), {
      action,
      targetType: 'floor_task',
      targetId,
      after,
      reason,
    });
  }
}

const round = (n: number, dp: number) => Math.round(n * 10 ** dp) / 10 ** dp;

const approvalView = (a: ApprovalRow) => ({
  id: a.id,
  approvalNo: a.approvalNo,
  type: a.type,
  status: a.status,
  binId: a.binId,
  reasonCode: a.reasonCode,
  note: a.note,
  requestedBy: a.requestedBy,
  requestedAt: a.createdAt.toISOString(),
  decidedBy: a.decidedBy,
  decidedAt: a.decidedAt?.toISOString() ?? null,
  decisionNote: a.decisionNote,
});
