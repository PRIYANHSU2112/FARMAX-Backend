import {
  AppError,
  ConflictError,
  ErrorCode,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import type { ShipmentInvoice } from '../../adapters/order-client.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import type { StockMove } from '../stock/index.js';
import { istToday } from '../../middleware/range.js';
import type { FlowActor } from './fulfilment.flow.js';
import type { JsonInput, ShipmentRow, TaskRow } from './fulfilment.repository.js';
import {
  type ChecklistItem,
  boxRange,
  hazConflict,
  invoiceLinesHash,
  invoiceLinesOf,
  istDay,
  istMonth,
} from './fulfilment.rules.js';

/** D-61: the invoice issued for one shipment before gate-out (null fields: flag off in dev). */
export interface GateInvoice {
  shipmentId: string;
  shipmentNo: string;
  linesHash: string | null;
  invoice: ShipmentInvoice | null;
  /** Invoice value above EWAY_BILL_THRESHOLD_PAISE: an e-way bill must travel (warning). */
  ewayBillRequired: boolean;
}

const actorOf = (c: Caller): FlowActor => ({
  type: 'STAFF',
  id: c.userId,
  requestId: c.requestId,
  access: c.access,
});

type Checklist = (ChecklistItem & {
  done: boolean;
  doneAt: string | null;
  doneBy: string | null;
})[];

/**
 * Warehouse floor (W3.06 / W3.07): pick-pack tasks with a checklist, pick batches, pick → pack →
 * QC → stage. Every step moves the exact lots (RESERVED → PICKED → PACKED) and the shipment in one
 * transaction; a QC fail sends it back to packing and raises a QUALITY exception.
 */
export class FulfilmentFloor {
  /** D-74 01.08 dock-to-stock: CN unload → put-away done, counted on the put-away day. */
  async noteDockToStock(tx: Tx, warehouseId: string, from: Date, at: Date): Promise<void> {
    const min = Math.max(0, (at.getTime() - from.getTime()) / 60_000);
    await this.repo.bumpDaily(tx, warehouseId, istDay(at), {
      dockToStockCount: 1,
      dockToStockMin: min,
    });
  }

  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'fulfilmentRepository'
      | 'shipmentFlow'
      | 'stockService'
      | 'assetsService'
      | 'fulfilmentSettings'
      | 'teamService'
      | 'calendarService'
      | 'storageService'
      | 'authClient'
      | 'docksService'
      | 'runInTransaction'
      | 'auditService'
      | 'fulfilmentExceptions'
      | 'orderClient'
      | 'config'
      | 'logger'
      | 'floorService'
      | 'fulfilmentPickingRepository'
      | 'fulfilmentHandover'
      | 'warehousesService'
    >,
  ) {}

  private get repo() {
    return this.deps.fulfilmentRepository;
  }

  // ── W3.06 assign ──

  /** Operators of a warehouse (work area filter) with their open task load (D-74: pick + floor + count, per kind). */
  async operators(
    caller: Caller,
    warehouseId: string,
    q: { workArea?: string; q?: string; onShift?: boolean },
  ) {
    caller.access.require('fulfilment.view', warehouseId);
    const today = istToday();
    const [shifts, picked, done] = await Promise.all([
      this.deps.calendarService.shiftsNow(warehouseId),
      this.repo.doneTasks(warehouseId, today),
      this.deps.floorService.doneSince(warehouseId, today),
    ]);
    const shiftOf = (id: string | null) => (id === null ? undefined : shifts.get(id));
    const [members, load, floor] = await Promise.all([
      this.deps.teamService.list(caller, warehouseId),
      this.repo.openTaskLoad(warehouseId),
      this.deps.floorService.load(warehouseId),
    ]);
    const needle = q.q?.toLowerCase();
    return members
      .filter((m) => m.status === 'ACTIVE')
      .filter(
        (m) =>
          q.workArea === undefined ||
          m.workAreas.length === 0 ||
          m.workAreas.includes(q.workArea as never),
      )
      .filter((m) => needle === undefined || (m.fullName ?? '').toLowerCase().includes(needle))
      .filter((m) => q.onShift === undefined || (shiftOf(m.shiftId)?.onNow ?? false) === q.onShift)
      .map((m) => ({
        userId: m.userId,
        name: m.fullName,
        roleLabel: m.jobTitle ?? m.roles[0]?.roleName ?? null,
        jobTitle: m.jobTitle,
        workAreas: m.workAreas,
        onShift: shiftOf(m.shiftId)?.onNow ?? false,
        shift:
          m.shiftId === null || shiftOf(m.shiftId) === undefined
            ? null
            : { id: m.shiftId, name: shiftOf(m.shiftId)?.name ?? null },
        completedToday: (picked.get(m.userId) ?? 0) + (done.get(m.userId) ?? 0),
        ...((
          pick: number,
          f: { PUTAWAY: number; REPLENISH: number; BIN_TRANSFER: number; COUNT: number },
        ) => ({
          openTasks: pick + f.PUTAWAY + f.REPLENISH + f.BIN_TRANSFER + f.COUNT,
          load: {
            pick,
            putaway: f.PUTAWAY,
            replenish: f.REPLENISH,
            binTransfer: f.BIN_TRANSFER,
            count: f.COUNT,
          },
        }))(
          load.get(m.userId) ?? 0,
          floor.get(m.userId) ?? { PUTAWAY: 0, REPLENISH: 0, BIN_TRANSFER: 0, COUNT: 0 },
        ),
      }))
      .sort((a, b) => a.openTasks - b.openTasks || (a.name ?? '').localeCompare(b.name ?? ''));
  }

  /** D-74 W13 freeze preview: open lot allocations in these bins, and those already being picked. */
  binActivity(warehouseId: string, binIds: readonly string[]) {
    return this.repo.binActivity(warehouseId, binIds);
  }

  /** D-74 W8: pick tasks of a user (my tasks / my stats). */
  async myTasks(userId: string, warehouseIds: 'ALL' | readonly string[], since: Date) {
    return await this.repo.myTasks(userId, warehouseIds, since);
  }

  async template(warehouseId?: string) {
    const [pick, qc] = await Promise.all([
      this.deps.fulfilmentSettings.get('fulfilment.checklistTemplate', warehouseId),
      this.deps.fulfilmentSettings.get('fulfilment.qcChecklist', warehouseId),
    ]);
    return { type: 'PICK_PACK', checklist: pick, qcChecklist: qc };
  }

  async assign(
    caller: Caller,
    shipmentId: string,
    input: {
      assigneeUserId: string;
      priority?: 'STANDARD' | 'PRIORITY';
      deadlineAt?: string;
      note?: string | null;
    },
    batchId: string | null = null,
    txIn?: Tx,
  ): Promise<TaskRow> {
    const run = async (tx: Tx) => {
      const s = await this.lock(tx, caller, shipmentId, 'fulfilment.manage');
      if (s.status !== 'ALLOCATED')
        throw new ConflictError(
          s.status === 'ASSIGNED'
            ? 'Already assigned; reassign the task instead'
            : 'Allocate stock (FEFO) first',
          { details: { reason: s.status === 'ASSIGNED' ? 'ALREADY_ASSIGNED' : 'NOT_ALLOCATED' } },
        );
      // D-75: an order planned into a wave gets its task when the wave is released.
      if ((await this.repo.openTaskOf(tx, s.id)) !== null)
        throw new ConflictError('The order is in a wave; release or close the wave instead', {
          details: { reason: 'IN_WAVE' },
        });
      const tpl = await this.deps.fulfilmentSettings.get(
        'fulfilment.checklistTemplate',
        s.warehouseId,
      );
      const checklist: Checklist = tpl
        .filter((i) => i.key !== 'cold_chain' || s.coldRequired)
        .map((i) => ({ ...i, done: false, doneAt: null, doneBy: null }));
      const task = await this.repo.createTask(tx, {
        taskNo: await this.deps.stockService.nextDocNo(tx, 'TSK'),
        shipmentId: s.id,
        warehouseId: s.warehouseId,
        type: 'PICK_PACK',
        assigneeUserId: input.assigneeUserId,
        priority: input.priority ?? s.priority,
        deadlineAt: input.deadlineAt === undefined ? s.slaDueAt : new Date(input.deadlineAt),
        checklist: checklist as unknown as JsonInput,
        pickBatchId: batchId,
        createdBy: caller.userId,
      });
      await this.deps.shipmentFlow.move(tx, s, 'ASSIGNED', actorOf(caller), 'TASK_ASSIGNED', {
        note: input.note ?? null,
        data: input.priority === undefined ? {} : { priority: input.priority },
      });
      await this.audit(tx, caller, 'fulfilment.task_assigned', task.id, {
        shipmentId: s.id,
        assigneeUserId: input.assigneeUserId,
      });
      return task;
    };
    return txIn === undefined ? this.deps.runInTransaction(run) : run(txIn);
  }

  /** W3.07 "Batch #B-…": one pick batch, one task per allocated shipment. */
  async batch(
    caller: Caller,
    input: {
      shipmentIds: string[];
      assigneeUserId: string;
      priority?: 'STANDARD' | 'PRIORITY';
      deadlineAt?: string;
    },
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const first = await this.repo.shipment(input.shipmentIds[0] ?? '', tx);
      if (first === null) throw new NotFoundError('Shipment');
      caller.access.require('fulfilment.manage', first.warehouseId);
      const b = await this.repo.createPickBatch(tx, {
        batchNo: await this.deps.stockService.nextDocNo(tx, 'B'),
        warehouseId: first.warehouseId,
        createdBy: caller.userId,
      });
      const tasks = [];
      for (const id of new Set(input.shipmentIds)) {
        const s = await this.repo.shipment(id, tx);
        if (s?.warehouseId !== first.warehouseId)
          throw new ValidationError([
            { path: 'body.shipmentIds', message: 'all shipments must be at one warehouse' },
          ]);
        tasks.push(await this.assign(caller, id, input, b.id, tx));
      }
      return {
        batchId: b.id,
        batchNo: b.batchNo,
        tasks: tasks.map((t) => ({ id: t.id, taskNo: t.taskNo, shipmentId: t.shipmentId })),
      };
    });
  }

  async patchTask(
    caller: Caller,
    taskId: string,
    input: {
      assigneeUserId?: string;
      priority?: 'STANDARD' | 'PRIORITY';
      deadlineAt?: string | null;
      status?: 'CANCELLED';
      note?: string | null;
      expectedVersion: number;
    },
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const t = await this.repo.lockTask(tx, taskId);
      if (t === null) throw new NotFoundError('Task');
      caller.access.require('fulfilment.manage', t.warehouseId);
      if (t.version !== input.expectedVersion)
        throw new ConflictError('The task changed', { details: { reason: 'VERSION_CONFLICT' } });
      if (t.status === 'DONE' || t.status === 'CANCELLED')
        throw new ConflictError('The task is closed', { details: { reason: 'INVALID_STATE' } });
      const updated = await this.repo.updateTask(tx, taskId, {
        ...(input.assigneeUserId === undefined ? {} : { assigneeUserId: input.assigneeUserId }),
        ...(input.priority === undefined ? {} : { priority: input.priority }),
        ...(input.deadlineAt === undefined
          ? {}
          : { deadlineAt: input.deadlineAt === null ? null : new Date(input.deadlineAt) }),
        ...(input.status === undefined ? {} : { status: input.status }),
      });
      const s = await this.repo.lockShipment(tx, t.shipmentId);
      if (s !== null) {
        if (input.status === 'CANCELLED' && s.status === 'ASSIGNED')
          await this.deps.shipmentFlow.move(tx, s, 'ALLOCATED', actorOf(caller), 'TASK_CANCELLED', {
            note: input.note ?? null,
          });
        else if (input.assigneeUserId !== undefined)
          await this.deps.shipmentFlow.note(
            tx,
            s,
            'TASK_REASSIGNED',
            actorOf(caller),
            input.note ?? null,
          );
        if (input.priority !== undefined)
          await this.repo.updateShipment(tx, s.id, { priority: input.priority });
      }
      await this.audit(tx, caller, 'fulfilment.task_updated', taskId, input, input.note ?? null);
      return this.taskView(updated);
    });
  }

  async tickChecklist(caller: Caller, taskId: string, key: string, done: boolean) {
    return this.deps.runInTransaction(async (tx) => {
      const t = await this.repo.lockTask(tx, taskId);
      if (t === null) throw new NotFoundError('Task');
      caller.access.require('fulfilment.view', t.warehouseId);
      if (
        t.assigneeUserId !== caller.userId &&
        !caller.access.can('fulfilment.manage', t.warehouseId)
      )
        throw new ConflictError('Only the assignee or a supervisor can tick the checklist', {
          details: { reason: 'NOT_ASSIGNEE' },
        });
      const list = t.checklist as unknown as Checklist;
      const item = list.find((i) => i.key === key);
      if (item === undefined) throw new NotFoundError('Checklist item');
      item.done = done;
      item.doneAt = done ? new Date().toISOString() : null;
      item.doneBy = done ? caller.userId : null;
      return this.taskView(
        await this.repo.updateTask(tx, taskId, {
          checklist: list as unknown as JsonInput,
        }),
      );
    });
  }

  async tasks(
    caller: Caller,
    q: {
      assignee?: string;
      status?: string;
      warehouseId?: string;
      pickBatchId?: string;
      priority?: 'URGENT' | 'HIGH' | 'STANDARD';
      type?: string;
      q?: string;
      date?: string;
      cursor?: string;
      limit: number;
    },
  ) {
    if (q.warehouseId !== undefined) caller.access.require('fulfilment.view', q.warehouseId);
    const scope =
      q.warehouseId !== undefined ? [q.warehouseId] : caller.access.scope('fulfilment.view');
    const rows = await this.repo.tasks({
      warehouseIds: scope,
      ...(q.assignee === undefined
        ? {}
        : { assigneeUserId: q.assignee === 'me' ? caller.userId : q.assignee }),
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.pickBatchId === undefined ? {} : { pickBatchId: q.pickBatchId }),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      ...(q.priority === undefined ? {} : { band: q.priority }),
      ...(q.type === undefined ? {} : { type: q.type }),
      ...(q.q === undefined
        ? {}
        : { search: { q: q.q, shipmentIds: await this.repo.shipmentIdsLike(q.q) } }),
      ...(q.date === undefined ? {} : { createdFrom: new Date(`${q.date}T00:00:00+05:30`) }),
      limit: q.limit,
    });
    const items = rows.slice(0, q.limit);
    const shipments = new Map(
      (await this.repo.shipmentsByIds(items.map((t) => t.shipmentId))).map((s) => [s.id, s]),
    );
    // D-78 C33: who, which order, how much and where to start.
    const [orderNos, names, bins] = await Promise.all([
      this.repo.orderNos([...shipments.values()].map((s) => s.orderId)),
      this.deps.authClient
        .contacts(items.flatMap((t) => (t.assigneeUserId === null ? [] : [t.assigneeUserId])))
        .catch(() => new Map<string, { fullName: string | null }>()),
      this.deps.fulfilmentPickingRepository.binsOfShipments(items.map((t) => t.shipmentId)),
    ]);
    const locs = await this.deps.storageService.binLocations(bins.map((b) => b.binId));
    const firstBin = new Map<string, string>();
    for (const b of [...bins].sort((x, y) => {
      const a = locs.get(x.binId);
      const c = locs.get(y.binId);
      return (
        (a?.zoneSortOrder ?? 0) - (c?.zoneSortOrder ?? 0) ||
        (a?.binCode ?? '').localeCompare(c?.binCode ?? '')
      );
    })) {
      const code = locs.get(b.binId)?.binCode;
      if (code !== undefined && !firstBin.has(b.shipmentId)) firstBin.set(b.shipmentId, code);
    }
    const now = Date.now();
    return {
      items: items.map((t) => {
        const s = shipments.get(t.shipmentId);
        return {
          ...this.taskView(t),
          shipmentNo: s?.shipmentNo ?? null,
          shipmentStatus: s?.status ?? null,
          orderNo: s === undefined ? null : (orderNos.get(s.orderId) ?? null),
          assignee:
            t.assigneeUserId === null
              ? null
              : { id: t.assigneeUserId, name: names.get(t.assigneeUserId)?.fullName ?? null },
          priorityBand:
            t.deadlineAt !== null && t.deadlineAt.getTime() < now
              ? 'URGENT'
              : t.priority === 'PRIORITY'
                ? 'HIGH'
                : 'STANDARD',
          linesSummary:
            s === undefined ? null : `${String(s.lineCount)} lines · ${String(s.unitCount)} units`,
          firstBin: firstBin.get(t.shipmentId) ?? null,
        };
      }),
      nextCursor: rows.length > q.limit ? (items.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async task(caller: Caller, id: string) {
    const t = await this.repo.task(id);
    if (t === null) throw new NotFoundError('Task');
    caller.access.require('fulfilment.view', t.warehouseId);
    return this.taskView(t);
  }

  // ── W3.07 floor steps ──

  /** Picks units of allocations (RESERVED → PICKED). No lines = everything still to pick. */
  async pick(
    caller: Caller,
    shipmentId: string,
    input: { lines?: { allocationId: string; qty: number }[] },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const s = await this.lock(tx, caller, shipmentId, 'inventory.pick');
      const allocs = (await this.repo.allocations(s.id, tx)).filter(
        (a) => a.status === 'ALLOCATED',
      );
      await this.pickInTx(
        tx,
        caller,
        s,
        input.lines ?? allocs.map((a) => ({ allocationId: a.id, qty: a.qty - a.pickedQty })),
      );
    });
    return this.state(shipmentId);
  }

  /**
   * Picks units of open allocations of a locked shipment (RESERVED → PICKED, `unitCodes` = the
   * exact scanned units). Shared by the quantity pick and the D-75 pick scan.
   */
  async pickInTx(
    tx: Tx,
    caller: Caller,
    s: ShipmentRow,
    want: readonly { allocationId: string; qty: number; unitCodes?: readonly string[] }[],
  ): Promise<void> {
    {
      if (!['ALLOCATED', 'ASSIGNED', 'PICKING'].includes(s.status))
        throw new ConflictError(`A ${s.status} shipment cannot be picked`, {
          details: { reason: 'INVALID_STATE' },
        });
      if (s.holdActive)
        throw new ConflictError('The order is on hold', { details: { reason: 'ON_HOLD' } });
      // D-75: a wave's orders are picked after the wave is released.
      const open = await this.repo.openTaskOf(tx, s.id);
      if (
        open !== null &&
        open.pickBatchId !== null &&
        (await this.deps.fulfilmentPickingRepository.waveStatus(tx, open.pickBatchId)) === 'OPEN'
      )
        throw new ConflictError('The wave is not released yet', {
          details: { reason: 'WAVE_NOT_RELEASED' },
        });
      const allocs = (await this.repo.allocations(s.id, tx)).filter(
        (a) => a.status === 'ALLOCATED',
      );
      const moves: StockMove[] = [];
      const perLine = new Map<number, number>();
      for (const w of want) {
        const a = allocs.find((x) => x.id === w.allocationId);
        if (a === undefined)
          throw new ValidationError([
            { path: 'body.lines', message: 'allocation is not open on this shipment' },
          ]);
        if (w.qty <= 0) continue;
        if (w.qty > a.qty - a.pickedQty)
          throw new ValidationError([
            { path: 'body.lines', message: `at most ${String(a.qty - a.pickedQty)} left to pick` },
          ]);
        moves.push({
          type: 'PICK',
          from: 'RESERVED',
          to: 'PICKED',
          qty: w.qty,
          source: { id: a.positionId },
          shipmentId: s.id,
          ...(w.unitCodes === undefined ? {} : { unitCodes: w.unitCodes }),
        });
        const picked = a.pickedQty + w.qty;
        await this.repo.updateAllocation(tx, a.id, {
          pickedQty: picked,
          ...(picked === a.qty ? { status: 'PICKED' } : {}),
        });
        perLine.set(a.lineNo, (perLine.get(a.lineNo) ?? 0) + w.qty);
      }
      const actor = actorOf(caller);
      await this.deps.shipmentFlow.stock(tx, s, moves, 'PICK', actor);
      for (const [lineNo, qty] of perLine) {
        const l = s.lines.find((x) => x.lineNo === lineNo);
        if (l !== undefined)
          await this.repo.updateLine(tx, s.id, lineNo, { pickedQty: l.pickedQty + qty });
      }
      if (s.status !== 'PICKING') {
        await this.deps.shipmentFlow.move(tx, s, 'PICKING', actor, 'PICK_STARTED');
        const t = await this.repo.openTaskOf(tx, s.id);
        if (t !== null && t.status === 'OPEN')
          await this.repo.updateTask(tx, t.id, { status: 'IN_PROGRESS', startedAt: new Date() });
      }
      const units = moves.reduce((n, m) => n + m.qty, 0);
      if (units > 0)
        await this.repo.bumpDaily(tx, s.warehouseId, istDay(new Date()), { itemsPicked: units });
    }
  }

  /** Every allocated unit picked → PACKING. */
  async pickComplete(caller: Caller, shipmentId: string, note?: string) {
    await this.deps.runInTransaction(async (tx) =>
      this.pickCompleteInTx(
        tx,
        caller,
        await this.lock(tx, caller, shipmentId, 'inventory.pick'),
        note,
      ),
    );
    return this.state(shipmentId);
  }

  /**
   * PICKING → PACKING on a locked shipment. D-75: refused while a short pick is OPEN or a
   * SHORTAGE exception is open on the shipment (a supervisor decides first).
   */
  async pickCompleteInTx(tx: Tx, caller: Caller, s: ShipmentRow, note?: string): Promise<void> {
    {
      if (s.status !== 'PICKING')
        throw new ConflictError('Picking has not started', {
          details: { reason: 'INVALID_STATE' },
        });
      const open = (await this.repo.allocations(s.id, tx)).filter((a) => a.status === 'ALLOCATED');
      if (open.length > 0)
        throw new ConflictError(`${String(open.length)} lots are not fully picked`, {
          details: { reason: 'PICK_INCOMPLETE', allocationIds: open.map((a) => a.id) },
        });
      const pr = this.deps.fulfilmentPickingRepository;
      if (await pr.openShortPickOf(tx, s.id))
        throw new ConflictError('A short pick is waiting for a supervisor', {
          details: { reason: 'SHORT_PICK_OPEN' },
        });
      if (await pr.openShortageOf(tx, s.id))
        throw new ConflictError('A shortage exception is open on this shipment', {
          details: { reason: 'SHORTAGE_OPEN' },
        });
      await this.deps.shipmentFlow.move(tx, s, 'PACKING', actorOf(caller), 'PICK_COMPLETED', {
        note: note ?? null,
      });
    }
  }

  /** Packs every picked lot (PICKED → PACKED) into the listed packages → QC. */
  async pack(
    caller: Caller,
    shipmentId: string,
    input: {
      packages: {
        packageType: 'BAG' | 'BOX' | 'PALLET' | 'DRUM' | 'CAN' | 'CASK' | 'TANK';
        weightKg?: number | null;
        count?: number;
        shipperTag?: string;
        loggerSerial?: string;
        sealNo?: string;
        coolantCount?: number;
      }[];
    },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const s = await this.lock(tx, caller, shipmentId, 'fulfilment.manage');
      if (s.status !== 'PACKING')
        throw new ConflictError('Finish picking first', { details: { reason: 'INVALID_STATE' } });
      const actor = actorOf(caller);
      await this.packStockInTx(tx, caller, s);
      const { range, requireColdAssets } = await this.packRange(tx, s);
      if (
        s.coldRequired &&
        requireColdAssets &&
        input.packages.some((p) => p.shipperTag === undefined || p.loggerSerial === undefined)
      )
        throw new AppError(
          ErrorCode.VALIDATION_ERROR,
          'Every cold box needs a shipper and a temperature logger',
          422,
          { details: { reason: 'COLD_ASSETS_REQUIRED' } },
        );
      const rows: {
        boxNo: number;
        packageType: (typeof input.packages)[number]['packageType'];
        weightKg: string | null;
        shipperTag: string | null;
        loggerSerial: string | null;
        sealNo: string | null;
        coolantCount: number;
        tempMinC: string | null;
        tempMaxC: string | null;
        createdBy: string;
      }[] = [];
      for (const p of input.packages)
        for (let i = 0; i < (p.count ?? 1); i += 1)
          rows.push({
            boxNo: rows.length + 1,
            packageType: p.packageType,
            weightKg:
              p.weightKg === undefined || p.weightKg === null ? null : p.weightKg.toFixed(3),
            shipperTag: p.shipperTag ?? null,
            loggerSerial: p.loggerSerial ?? null,
            sealNo: p.sealNo ?? null,
            coolantCount: p.coolantCount ?? 0,
            tempMinC: range.minC === null ? null : range.minC.toFixed(1),
            tempMaxC: range.maxC === null ? null : range.maxC.toFixed(1),
            createdBy: caller.userId,
          });
      await this.deps.assetsService.packForShipment(tx, { userId: caller.userId }, s, rows);
      await this.repo.replacePackages(tx, s.id, rows);
      await this.deps.shipmentFlow.move(tx, s, 'QC', actor, 'PACKED', {
        data: { palletCount: rows.filter((r) => r.packageType === 'PALLET').length },
        note: `${String(rows.length)} packages`,
      });
    });
    return this.state(shipmentId);
  }

  /** Picked lots PICKED → PACKED (stock + allocations), lines packedQty = pickedQty (old + D-75 pack). */
  async packStockInTx(tx: Tx, caller: Caller, s: ShipmentRow): Promise<void> {
    const picked = (await this.repo.allocations(s.id, tx)).filter((a) => a.status === 'PICKED');
    const moves: StockMove[] = picked.map((a) => ({
      type: 'PACK' as const,
      from: 'PICKED' as const,
      to: 'PACKED' as const,
      qty: a.qty,
      source: { id: a.positionId },
      shipmentId: s.id,
    }));
    await this.deps.shipmentFlow.stock(tx, s, moves, 'PACK', actorOf(caller));
    for (const a of picked) await this.repo.updateAllocation(tx, a.id, { status: 'PACKED' });
    for (const l of s.lines)
      await this.repo.updateLine(tx, s.id, l.lineNo, { packedQty: l.pickedQty });
    const units = picked.reduce((n, a) => n + a.qty, 0);
    if (units > 0)
      await this.repo.bumpDaily(tx, s.warehouseId, istDay(new Date()), { itemsPacked: units });
  }

  /**
   * D-67: the box range is the intersection of the lines' temperature classes; HAZ never travels
   * with cold-chain or feed lines (422). Also says whether cold boxes need a shipper + logger.
   */
  async packRange(tx: Tx, s: ShipmentRow) {
    const set = await this.deps.fulfilmentSettings.all(s.warehouseId);
    const variants = await this.deps.stockService.variantRows(
      s.lines.map((l) => l.variantId),
      tx,
    );
    const range = boxRange(
      variants.map((v) => v.temperatureClass),
      set['fulfilment.temperatureRanges'],
    );
    if (range === null)
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        'These items cannot share a box (temperature ranges do not overlap); split the shipment',
        422,
        {
          details: {
            reason: 'INCOMPATIBLE_TEMPERATURE_CLASSES',
            classes: [...new Set(variants.map((v) => v.temperatureClass))],
          },
        },
      );
    if (hazConflict(variants, set['fulfilment.feedRootCategoryIds']))
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        'Hazardous items cannot travel with cold-chain or feed items; split the shipment',
        422,
        { details: { reason: 'HAZ_SEGREGATION' } },
      );
    return { range, requireColdAssets: set['fulfilment.requireColdAssets'] };
  }

  /** QC result: pass keeps it in QC with `qcPassedAt` (ready to stage); fail → back to packing. */
  async qc(
    caller: Caller,
    shipmentId: string,
    input: {
      checks: { key: string; passed: boolean }[];
      tempC?: number | null;
      note?: string | null;
    },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const s = await this.lock(tx, caller, shipmentId, 'fulfilment.manage');
      if (s.status !== 'QC')
        throw new ConflictError('Pack the shipment first', {
          details: { reason: 'INVALID_STATE' },
        });
      const tpl = await this.deps.fulfilmentSettings.get('fulfilment.qcChecklist', s.warehouseId);
      const missing = tpl.filter((t) => !input.checks.some((c) => c.key === t.key));
      if (missing.length > 0)
        throw new ValidationError(
          missing.map((m) => ({ path: 'body.checks', message: `missing check ${m.key}` })),
        );
      const pass = input.checks.every((c) => c.passed);
      const attempts = await this.repo.qcChecks(s.id, tx);
      await this.repo.addQcCheck(tx, {
        shipmentId: s.id,
        attempt: attempts.length + 1,
        checks: input.checks.map((c) => ({
          ...c,
          label: tpl.find((t) => t.key === c.key)?.label ?? c.key,
        })),
        tempC: input.tempC === undefined || input.tempC === null ? null : input.tempC.toFixed(2),
        result: pass ? 'PASS' : 'FAIL',
        note: input.note ?? null,
        checkedBy: caller.userId,
      });
      const actor = actorOf(caller);
      if (attempts.length === 0)
        await this.repo.bumpDaily(tx, s.warehouseId, istDay(new Date()), {
          qcTotal: 1,
          ...(pass ? { qcFirst: 1 } : {}),
        });
      if (pass) {
        await this.repo.updateShipment(tx, s.id, {
          qcPassedAt: new Date(),
          ...(attempts.length === 0 ? { qcFirstPass: true } : {}),
        });
        await this.deps.shipmentFlow.note(tx, s, 'QC_PASSED', actor, input.note ?? null);
      } else {
        await this.repo.updateShipment(
          tx,
          s.id,
          attempts.length === 0 ? { qcFirstPass: false } : {},
        );
        await this.deps.shipmentFlow.move(tx, s, 'PACKING', actor, 'QC_FAILED', {
          note: input.note ?? null,
        });
        await this.deps.fulfilmentExceptions.raise(tx, {
          type: 'QUALITY',
          cause: 'QC_FAIL',
          severity: 'HIGH',
          warehouseId: s.warehouseId,
          orderId: s.orderId,
          shipmentId: s.id,
          title: `QC failed: ${input.checks
            .filter((c) => !c.passed)
            .map((c) => c.key)
            .join(', ')}`,
          diagnostic: { checks: input.checks, tempC: input.tempC ?? null },
          proposal: { action: 'REPACK' },
          reportedBy: caller.userId,
          dedupeKey: `qc:${s.id}:${String(attempts.length + 1)}`,
        });
      }
    });
    return this.state(shipmentId);
  }

  /** QC passed → staged at a staging area (READY_TO_DISPATCH); the task is done. */
  async stage(
    caller: Caller,
    shipmentId: string,
    input: {
      stagingAreaId?: string | null;
      palletCount?: number;
      dispatcherId?: string;
      handoverChecks?: { key: string; ok: boolean }[];
    },
  ) {
    // D-78 C40: the area must be this warehouse's, the dispatcher one of its staff.
    const before = await this.repo.shipment(shipmentId);
    if (before === null) throw new NotFoundError('Shipment');
    caller.access.require('fulfilment.manage', before.warehouseId);
    const area =
      input.stagingAreaId == null
        ? null
        : await this.deps.docksService.stagingArea(before.warehouseId, input.stagingAreaId);
    if (input.stagingAreaId != null && area === null)
      throw new ValidationError([
        { path: 'body.stagingAreaId', message: 'unknown staging area of this warehouse' },
      ]);
    if (input.dispatcherId !== undefined) {
      const members = await this.deps.authClient.scopeMembers(before.warehouseId);
      if (!members.some((m) => m.userId === input.dispatcherId))
        throw new ValidationError([
          { path: 'body.dispatcherId', message: 'not a member of this warehouse' },
        ]);
    }
    await this.deps.runInTransaction(async (tx) => {
      const s = await this.lock(tx, caller, shipmentId, 'fulfilment.manage');
      if (s.status !== 'QC' || s.qcPassedAt === null)
        throw new ConflictError('QC has not passed', { details: { reason: 'QC_PENDING' } });
      const actor = actorOf(caller);
      await this.deps.shipmentFlow.move(tx, s, 'READY_TO_DISPATCH', actor, 'STAGED', {
        data: {
          stagingAreaId: input.stagingAreaId ?? null,
          ...(input.palletCount === undefined ? {} : { palletCount: input.palletCount }),
          ...(input.dispatcherId === undefined ? {} : { dispatcherId: input.dispatcherId }),
          ...(input.handoverChecks === undefined ? {} : { handoverChecks: input.handoverChecks }),
        },
      });
      const t = await this.repo.openTaskOf(tx, s.id);
      if (t !== null) {
        await this.repo.updateTask(tx, t.id, { status: 'DONE', completedAt: new Date() });
        if (t.pickBatchId !== null) await this.repo.closePickBatchIfDone(tx, t.pickBatchId);
      }
    });
    const names =
      input.dispatcherId === undefined
        ? undefined
        : await this.deps.authClient.contacts([input.dispatcherId]).catch(() => undefined);
    return {
      ...(await this.state(shipmentId)),
      dispatcher:
        input.dispatcherId === undefined
          ? null
          : { id: input.dispatcherId, name: names?.get(input.dispatcherId)?.fullName ?? null },
      stagingArea: area === null ? null : { id: area.id, name: area.name },
      handoverChecks: input.handoverChecks ?? [],
    };
  }

  /** W3.07 bulk update: each shipment on its own (one failure never blocks the rest). */
  async bulk(
    caller: Caller,
    input: {
      ids: string[];
      action: 'ASSIGN' | 'PICK_ALL' | 'PICK_COMPLETE' | 'STAGE' | 'PRIORITY';
      assigneeUserId?: string;
      priority?: 'STANDARD' | 'PRIORITY';
      stagingAreaId?: string;
    },
  ) {
    const results: { id: string; ok: boolean; reason: string | null }[] = [];
    for (const id of new Set(input.ids)) {
      try {
        if (input.action === 'ASSIGN') {
          if (input.assigneeUserId === undefined)
            throw new ValidationError([{ path: 'body.assigneeUserId', message: 'is required' }]);
          await this.assign(caller, id, {
            assigneeUserId: input.assigneeUserId,
            ...(input.priority === undefined ? {} : { priority: input.priority }),
          });
        } else if (input.action === 'PICK_ALL') await this.pick(caller, id, {});
        else if (input.action === 'PICK_COMPLETE') await this.pickComplete(caller, id);
        else if (input.action === 'STAGE')
          await this.stage(caller, id, { stagingAreaId: input.stagingAreaId ?? null });
        else
          await this.deps.runInTransaction(async (tx) => {
            const s = await this.lock(tx, caller, id, 'fulfilment.manage');
            await this.repo.updateShipment(tx, s.id, { priority: input.priority ?? 'PRIORITY' });
            await this.deps.shipmentFlow.note(
              tx,
              s,
              'PRIORITY_CHANGED',
              actorOf(caller),
              input.priority ?? 'PRIORITY',
            );
          });
        results.push({ id, ok: true, reason: null });
      } catch (err) {
        results.push({
          id,
          ok: false,
          reason:
            (err as { details?: { reason?: string } }).details?.reason ??
            (err instanceof Error ? err.message.slice(0, 120) : 'ERROR'),
        });
      }
    }
    return { done: results.filter((r) => r.ok).length, results };
  }

  // ── gate-out (called by dispatch inside its trip transaction) ──

  /**
   * READY_TO_DISPATCH → DISPATCHED: packed lots leave (PACKED → DISPATCHED, silent to inventory),
   * allocations ISSUED, lines dispatched, one `dispatchId`, and `shipment.dispatched.v1` so
   * inventory issues the reservation line exactly once (§2a.11).
   */
  /**
   * D-61 gate-out step 1, OUTSIDE any transaction (no HTTP inside a DB transaction): issue (or
   * replay) the GST invoice of every READY shipment, 4 calls in parallel. order-service is
   * idempotent per shipment + lines hash, so a retry after any failure is safe. Refused →
   * 409 INVOICE_BLOCKED (nothing departs); unreachable → 503. With DISPATCH_REQUIRE_INVOICE off
   * (dev / test only) a failure is logged and the shipment goes without an invoice.
   */
  async prepareInvoices(
    shipmentIds: readonly string[],
    by: string | null,
  ): Promise<Map<string, GateInvoice>> {
    const { config, logger, orderClient } = this.deps;
    const rows = await Promise.all(shipmentIds.map((id) => this.repo.shipment(id)));
    const ready = rows.filter(
      (s): s is ShipmentRow => s !== null && s.status === 'READY_TO_DISPATCH' && !s.holdActive,
    );
    const out = new Map<string, GateInvoice>();
    const skip = (s: ShipmentRow, why: unknown) => {
      logger.warn({ shipmentNo: s.shipmentNo, why }, 'dispatching WITHOUT invoice (flag off)');
      out.set(s.id, {
        shipmentId: s.id,
        shipmentNo: s.shipmentNo,
        linesHash: null,
        invoice: null,
        ewayBillRequired: false,
      });
    };
    const one = async (s: ShipmentRow) => {
      const lines = invoiceLinesOf(s.lines);
      if (lines === null) {
        const details = {
          reason: 'INVOICE_BLOCKED',
          shipmentNo: s.shipmentNo,
          issues: [{ path: 'lines', message: 'a packed line has no order line' }],
        };
        if (!config.DISPATCH_REQUIRE_INVOICE) {
          skip(s, details);
          return;
        }
        throw new ConflictError(`${s.shipmentNo}: invoice cannot be issued`, { details });
      }
      const linesHash = invoiceLinesHash(lines);
      const rules = await this.deps.fulfilmentSettings.all(s.warehouseId);
      const refuse = (reason: string, message: string, extra: object = {}) =>
        new ConflictError(`${s.shipmentNo}: ${message}`, {
          details: { reason, shipmentId: s.id, shipmentNo: s.shipmentNo, ...extra },
        });
      // D-84: the invoice and its draft are made when the shipment is ready; the gate never issues one.
      const ready = rules['fulfilment.invoiceAt'] === 'READY_TO_DISPATCH';
      if (
        ready &&
        (s.invoiceDocNo === null ||
          s.invoiceHash !== linesHash ||
          s.draftInvoiceNo !== s.invoiceDocNo ||
          s.invoiceVoidMonth !== null)
      )
        throw refuse('INVOICE_NOT_READY', s.invoiceError ?? 'its invoice is not ready yet', {
          docNo: s.invoiceDocNo,
        });
      let r: Awaited<ReturnType<typeof orderClient.issueShipmentInvoice>>;
      try {
        const shipFrom = await this.deps.warehousesService.shipFrom(s.warehouseId);
        r = await orderClient.issueShipmentInvoice(s.orderId, s.id, {
          lines,
          linesHash,
          by,
          shipFrom,
        });
      } catch (err) {
        if (!config.DISPATCH_REQUIRE_INVOICE) {
          skip(s, err);
          return;
        }
        throw err;
      }
      if (!r.ok) {
        if (!config.DISPATCH_REQUIRE_INVOICE) {
          skip(s, r.conflict);
          return;
        }
        throw new ConflictError(`${s.shipmentNo}: ${r.conflict.message}`, {
          details: {
            reason: 'INVOICE_BLOCKED',
            shipmentNo: s.shipmentNo,
            invoice: r.conflict.details,
          },
        });
      }
      const { docNo } = r.invoice;
      if (ready && istMonth(new Date(r.invoice.issuedAt)) !== istMonth(new Date()))
        throw refuse(
          'INVOICE_OLD_MONTH',
          `invoice ${docNo} is of an earlier month and is being replaced`,
          { docNo },
        );
      if (rules['fulfilment.requireIrn'] && r.invoice.buyerGstin != null && r.invoice.irn == null)
        throw refuse('IRN_MISSING', `enter the IRN of invoice ${docNo} first`, { docNo });
      const ewayBillRequired = r.invoice.grandTotalPaise > config.EWAY_BILL_THRESHOLD_PAISE;
      if (ewayBillRequired && !(await this.deps.fulfilmentHandover.hasValidEway(s.id)))
        throw refuse('EWAY_BILL_MISSING', `enter the e-way bill of invoice ${docNo} first`, {
          docNo,
        });
      out.set(s.id, {
        shipmentId: s.id,
        shipmentNo: s.shipmentNo,
        linesHash,
        invoice: r.invoice,
        ewayBillRequired,
      });
    };
    let next = 0;
    const worker = async () => {
      while (next < ready.length) {
        const s = ready[next];
        next += 1;
        if (s !== undefined) await one(s);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, ready.length) }, worker));
    return out;
  }

  async dispatchInTx(
    tx: Tx,
    shipmentId: string,
    actor: FlowActor,
    note: string | null = null,
    invoice?: GateInvoice,
  ) {
    const s = await this.repo.lockShipment(tx, shipmentId);
    if (s === null) throw new NotFoundError('Shipment');
    if (s.status !== 'READY_TO_DISPATCH')
      throw new ConflictError(`${s.shipmentNo} is ${s.status}, not ready to dispatch`, {
        details: { reason: 'NOT_READY', shipmentId, status: s.status },
      });
    if (s.holdActive)
      throw new ConflictError(`${s.shipmentNo} is on hold`, {
        details: { reason: 'ON_HOLD', shipmentId },
      });
    // D-61 gate-out step 2: the goods leaving must be exactly the goods invoiced (re-checked under
    // the shipment row lock: an amendment between step 1 and now → INVOICE_STALE, retry re-issues).
    if (invoice === undefined && this.deps.config.DISPATCH_REQUIRE_INVOICE)
      throw new ConflictError(`${s.shipmentNo} has no invoice`, {
        details: { reason: 'INVOICE_MISSING', shipmentId },
      });
    if (invoice?.linesHash != null) {
      const now = invoiceLinesOf(s.lines);
      if (now === null || invoiceLinesHash(now) !== invoice.linesHash)
        throw new ConflictError(
          `${s.shipmentNo} changed after its invoice was issued; depart again`,
          {
            details: { reason: 'INVOICE_STALE', shipmentId, docNo: invoice.invoice?.docNo ?? null },
          },
        );
    }
    // D-84: re-checked under the row lock the month-end job takes too.
    if (s.invoiceVoidMonth !== null)
      throw new ConflictError(`${s.shipmentNo}: its invoice is being voided for the month end`, {
        details: { reason: 'INVOICE_VOIDING', shipmentId },
      });
    if (
      s.draftInvoiceNo !== null &&
      (s.draftInvoiceNo !== invoice?.invoice?.docNo ||
        s.invoiceIssuedAt === null ||
        istMonth(s.invoiceIssuedAt) !== istMonth(new Date()))
    )
      throw new ConflictError(`${s.shipmentNo}: its invoice changed; depart again`, {
        details: { reason: 'INVOICE_STALE', shipmentId, docNo: s.invoiceDocNo },
      });
    const packed = (await this.repo.allocations(s.id, tx)).filter((a) => a.status === 'PACKED');
    await this.deps.shipmentFlow.stock(
      tx,
      s,
      packed.map((a) => ({
        type: 'ISSUE' as const,
        from: 'PACKED' as const,
        to: 'DISPATCHED' as const,
        qty: a.qty,
        source: { id: a.positionId },
        shipmentId: s.id,
      })),
      'ISSUE',
      actor,
      note,
      true,
    );
    for (const a of packed) await this.repo.updateAllocation(tx, a.id, { status: 'ISSUED' });
    for (const l of s.lines)
      await this.repo.updateLine(tx, s.id, l.lineNo, { dispatchedQty: l.packedQty });
    const dispatchId = uuidv7();
    const inv = invoice?.invoice ?? null;
    await this.deps.shipmentFlow.move(tx, s, 'DISPATCHED', actor, 'DISPATCHED', {
      note,
      // D-75: the documents view reads the invoice that left with the goods from this cache.
      data: {
        dispatchId,
        ...(inv === null
          ? {}
          : {
              invoiceDocNo: inv.docNo,
              invoiceHash: inv.linesHash,
              invoiceIssuedAt: new Date(inv.issuedAt),
              ...(inv.voidedDocNo === null ? {} : { invoiceReplacedDocNo: inv.voidedDocNo }),
            }),
      },
    });
    await this.publishDispatch(
      tx,
      { ...s, dispatchId },
      s.lines.map((l) => ({ variantId: l.variantId, qty: l.packedQty })),
    );
    await this.publishShipmentBatches(tx, s, packed);
    return { shipmentId: s.id, shipmentNo: s.shipmentNo, dispatchId };
  }

  /**
   * D-60: which batches left in this shipment and to whom (user id only), in the gate-out
   * transaction. quality-service keeps the buyer list (customer certificates, recall notices).
   */
  private async publishShipmentBatches(
    tx: Tx,
    s: Pick<ShipmentRow, 'id' | 'shipmentNo' | 'orderId' | 'warehouseId'>,
    packed: { variantId: string; batchId: string; qty: number }[],
  ) {
    const order = await this.repo.order(s.orderId, tx);
    if (order?.userId == null || packed.length === 0) return;
    await emitWarehouseEvent(
      tx,
      'warehouse.shipment_batches.v1',
      {
        shipmentId: s.id,
        shipmentNo: s.shipmentNo,
        orderId: s.orderId,
        orderNo: order.orderNo,
        customerUserId: order.userId,
        warehouseId: s.warehouseId,
        dispatchedAt: new Date().toISOString(),
        lines: packed.map((a) => ({ variantId: a.variantId, batchId: a.batchId, qty: a.qty })),
      },
      s.orderId,
    );
  }

  /** Re-sends `shipment.dispatched.v1` with the SAME dispatchId (reconcile dispatch check). */
  async republishDispatch(tx: Tx, shipmentId: string): Promise<boolean> {
    const s = await this.repo.shipment(shipmentId, tx);
    if (s?.dispatchId == null) return false;
    await this.publishDispatch(
      tx,
      s,
      s.lines.map((l) => ({ variantId: l.variantId, qty: l.dispatchedQty })),
    );
    return true;
  }

  private async publishDispatch(
    tx: Tx,
    s: Pick<ShipmentRow, 'id' | 'orderId' | 'warehouseId'> & { dispatchId: string | null },
    lines: { variantId: string; qty: number }[],
  ) {
    if (s.dispatchId === null) return;
    const merged = new Map<string, number>();
    for (const l of lines)
      if (l.qty > 0) merged.set(l.variantId, (merged.get(l.variantId) ?? 0) + l.qty);
    await emitWarehouseEvent(
      tx,
      'shipment.dispatched.v1',
      {
        dispatchId: s.dispatchId,
        shipmentId: s.id,
        orderId: s.orderId,
        warehouseId: s.warehouseId,
        lines: [...merged].map(([variantId, qty]) => ({ variantId, qty })),
      },
      s.orderId,
    );
  }

  // ── helpers ──

  private async state(shipmentId: string) {
    const s = await this.repo.shipment(shipmentId);
    if (s === null) throw new NotFoundError('Shipment');
    return {
      id: s.id,
      shipmentNo: s.shipmentNo,
      status: s.status,
      qcPassedAt: s.qcPassedAt,
      palletCount: s.palletCount,
      lines: s.lines.map((l) => ({
        lineNo: l.lineNo,
        variantId: l.variantId,
        ordered: l.qty - l.cancelledQty,
        allocated: l.allocatedQty,
        picked: l.pickedQty,
        packed: l.packedQty,
      })),
      version: s.version,
    };
  }

  private taskView(t: TaskRow) {
    const list = t.checklist as unknown as Checklist;
    return {
      id: t.id,
      taskNo: t.taskNo,
      shipmentId: t.shipmentId,
      warehouseId: t.warehouseId,
      type: t.type,
      assigneeUserId: t.assigneeUserId,
      priority: t.priority,
      deadlineAt: t.deadlineAt,
      status: t.status,
      checklist: list,
      checklistDone: list.filter((i) => i.done).length,
      checklistTotal: list.length,
      pickBatchId: t.pickBatchId,
      startedAt: t.startedAt,
      completedAt: t.completedAt,
      version: t.version,
    };
  }

  private async lock(
    tx: Tx,
    caller: Caller,
    shipmentId: string,
    key: string,
  ): Promise<ShipmentRow> {
    const s = await this.repo.lockShipment(tx, shipmentId);
    if (s === null) throw new NotFoundError('Shipment');
    caller.access.require(key, s.warehouseId);
    return s;
  }

  private async audit(
    tx: Tx,
    caller: Caller,
    action: string,
    id: string,
    after: unknown,
    reason: string | null = null,
  ) {
    await this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      { action, targetType: 'task', targetId: id, after: after as Record<string, unknown>, reason },
    );
  }
}
