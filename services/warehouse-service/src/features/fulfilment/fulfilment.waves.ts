import {
  AppError,
  ConflictError,
  ErrorCode,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { afterCommit } from '../../adapters/after-commit.js';
import { emitWarehouseEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, toPageResult } from '../../middleware/paging.js';
import type { FlowActor } from './fulfilment.flow.js';
import type { ContainerRow, SlotRow, WaveRow } from './fulfilment.picking.repository.js';

const actorOf = (c: Caller): FlowActor => ({
  type: 'STAFF',
  id: c.userId,
  requestId: c.requestId,
  access: c.access,
});
const unprocessable = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...details } });

export type WaveMethod = 'DISCRETE' | 'ZONE' | 'CLUSTER' | 'CART' | 'PUT_WALL';
/** Which container a method consolidates into (DISCRETE: none). */
const CONTAINER_OF: Record<string, 'CART' | 'PUT_WALL' | undefined> = {
  CART: 'CART',
  CLUSTER: 'CART',
  PUT_WALL: 'PUT_WALL',
  ZONE: 'PUT_WALL',
};
const IN_PICK = ['ALLOCATED', 'ASSIGNED', 'PICKING'];

/**
 * D-75 waves (06.42–06.48): a wave is a pick batch with a method. OPEN (planned: tasks without a
 * picker) → RELEASED (ASSIGNED, picker / zone operators pushed) → CLOSED (all picked, or by a
 * supervisor), OPEN → CANCELLED. Carts / put-walls hold one order per slot; consolidation takes
 * each OPEN slot's order PICKING → PACKING. Lock order: wave → shipments (id order) → slots.
 */
export class FulfilmentWaves {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'fulfilmentPickingRepository'
      | 'fulfilmentRepository'
      | 'fulfilmentPicking'
      | 'fulfilmentFloor'
      | 'fulfilmentQueries'
      | 'fulfilmentSettings'
      | 'shipmentFlow'
      | 'stockService'
      | 'storageService'
      | 'dispatchService'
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

  // ── reads ──

  /** 06.42 orders ready for a wave: ALLOCATED, no task, with their zones. */
  async eligible(
    caller: Caller,
    q: {
      warehouseId: string;
      routeId?: string;
      priority?: string;
      dueBefore?: string;
      cold?: boolean;
      limit: number;
    },
  ) {
    const scope = this.deps.fulfilmentQueries.scope(caller, q.warehouseId);
    const rows = await this.repo.eligible(
      scope,
      {
        warehouseId: q.warehouseId,
        ...(q.routeId === undefined ? {} : { routeId: q.routeId }),
        ...(q.priority === undefined ? {} : { priority: q.priority }),
        ...(q.dueBefore === undefined ? {} : { dueBefore: new Date(q.dueBefore) }),
        ...(q.cold === undefined ? {} : { cold: q.cold }),
      },
      q.limit,
    );
    const [zones, routes] = await Promise.all([
      this.zonesOf(rows.map((r) => r.shipmentId)),
      this.deps.dispatchService.routeNames(
        rows.flatMap((r) => (r.routeId === null ? [] : [r.routeId])),
      ),
    ]);
    return {
      items: rows.map((r) => ({
        ...r,
        routeName: r.routeId === null ? null : (routes.get(r.routeId) ?? null),
        zones: zones.get(r.shipmentId) ?? [],
      })),
      asOf: new Date().toISOString(),
    };
  }

  async list(caller: Caller, q: { warehouseId?: string; status?: string } & Paging) {
    const scope = this.deps.fulfilmentQueries.scope(caller, q.warehouseId);
    const rows = await this.repo.waves(scope, {
      ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
      ...(q.status === undefined ? {} : { status: q.status }),
      after: decodeCursor(q.cursor) as [string, string] | null,
      limit: q.limit,
    });
    const page = toPageResult(rows, q, (r) => [r.createdAt.toISOString(), r.id]);
    return { ...page, items: await this.views(page.items) };
  }

  /** 06.43 one wave: orders, zones (operators), slots, actions. */
  async get(caller: Caller, id: string) {
    const w = await this.repo.wave(id);
    if (w?.method == null) throw new NotFoundError('Wave');
    caller.access.require('fulfilment.view', w.warehouseId);
    const [[v], members, zoneRows, slots] = await Promise.all([
      this.views([w]),
      this.repo.waveMembers(id),
      this.repo.zones(id),
      this.repo.slotsOfWave(id),
    ]);
    const [zones, containers, names] = await Promise.all([
      this.zonesOf(members.map((m) => m.shipmentId)),
      Promise.all([...new Set(slots.map((s) => s.containerId))].map((c) => this.repo.container(c))),
      this.deps.authClient
        .contacts([
          ...zoneRows.flatMap((z) => (z.operatorUserId === null ? [] : [z.operatorUserId])),
          ...members.flatMap((m) => (m.assigneeUserId === null ? [] : [m.assigneeUserId])),
        ])
        .catch(() => new Map<string, { fullName: string | null }>()),
    ]);
    const ops = new Map(zoneRows.map((z) => [z.zoneId, z.operatorUserId]));
    const allZones = new Map<string, { id: string; code: string; name: string; orders: number }>();
    for (const list of zones.values())
      for (const z of list) {
        const cur = allZones.get(z.id) ?? { ...z, orders: 0 };
        cur.orders += 1;
        allZones.set(z.id, cur);
      }
    const code = new Map(containers.flatMap((c) => (c === null ? [] : [[c.id, c.code] as const])));
    const slotOf = new Map(
      slots
        .filter((s) => s.status === 'OPEN' || s.status === 'BLOCKED')
        .map((s) => [s.shipmentId, s]),
    );
    const who = (u: string | null) =>
      u === null ? null : { userId: u, name: names.get(u)?.fullName ?? null };
    return {
      ...v,
      orders: members.map((m) => ({
        ...m,
        assignee: who(m.assigneeUserId),
        zones: zones.get(m.shipmentId) ?? [],
        slot: ((s) =>
          s === undefined
            ? null
            : {
                containerId: s.containerId,
                containerCode: code.get(s.containerId) ?? null,
                slotNo: s.slotNo,
                status: s.status,
                blockReason: s.blockReason,
              })(slotOf.get(m.shipmentId)),
      })),
      zones: [...allZones.values()].map((z) => ({
        zoneId: z.id,
        code: z.code,
        name: z.name,
        orders: z.orders,
        operator: who(ops.get(z.id) ?? null),
      })),
      slots: slots.map((s) => ({
        ...this.slotView(s),
        containerCode: code.get(s.containerId) ?? null,
      })),
      actions: {
        release: w.status === 'OPEN',
        cancel: w.status === 'OPEN',
        close: w.status === 'RELEASED',
        consolidate: w.status === 'RELEASED' && slots.some((s) => s.status === 'OPEN'),
      },
    };
  }

  /** 06.45 / 06.51 the wave's open lines as stops (one zone when `zoneId`), with the order and slot. */
  async pickPath(caller: Caller, id: string, zoneId?: string) {
    const w = await this.repo.wave(id);
    if (w?.method == null) throw new NotFoundError('Wave');
    caller.access.require('fulfilment.view', w.warehouseId);
    const [members, slots] = await Promise.all([
      this.repo.waveMembers(id),
      this.repo.slotsOfWave(id),
    ]);
    const allocs = (await this.repo.openAllocations(members.map((m) => m.shipmentId))).filter(
      (a) => a.status === 'ALLOCATED' && a.qty > a.pickedQty,
    );
    const [variants, batches, locs] = await Promise.all([
      this.deps.stockService.variantRows(allocs.map((a) => a.variantId)),
      this.deps.stockService.batchRows(allocs.map((a) => a.batchId)),
      this.deps.storageService.binLocations(
        allocs.flatMap((a) => (a.binId === null ? [] : [a.binId])),
      ),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const b = new Map(batches.map((x) => [x.id, x]));
    const ship = new Map(members.map((m) => [m.shipmentId, m]));
    const slot = new Map(
      slots
        .filter((s) => s.status === 'OPEN' || s.status === 'BLOCKED')
        .map((s) => [s.shipmentId, s.slotNo]),
    );
    const lines = allocs
      .filter(
        (a) => zoneId === undefined || (a.binId !== null && locs.get(a.binId)?.zoneId === zoneId),
      )
      .map((a) => ({
        allocationId: a.id,
        binId: a.binId,
        shipmentId: a.shipmentId,
        shipmentNo: ship.get(a.shipmentId)?.shipmentNo ?? null,
        slotNo: slot.get(a.shipmentId) ?? null,
        sku: v.get(a.variantId)?.sku ?? null,
        name: v.get(a.variantId)?.name ?? null,
        batchNo: b.get(a.batchId)?.batchNo ?? null,
        expiryDate: b.get(a.batchId)?.expiryDate ?? null,
        remaining: a.qty - a.pickedQty,
      }));
    const stops = await this.deps.fulfilmentPicking.stops(lines);
    return {
      waveId: w.id,
      waveNo: w.batchNo,
      zoneId: zoneId ?? null,
      stopCount: stops.length,
      units: lines.reduce((n, l) => n + l.remaining, 0),
      stops,
    };
  }

  // ── commands ──

  /** 06.42 plan a wave: one OPEN pick task (no picker yet) per ALLOCATED order without a task. */
  async create(
    caller: Caller,
    input: {
      warehouseId: string;
      name?: string | null;
      method: WaveMethod;
      groupBy?: string | null;
      zoneId?: string | null;
      routeId?: string | null;
      cutoffAt?: string | null;
      assigneeUserId?: string | null;
      shipmentIds: string[];
    },
  ) {
    caller.access.require('fulfilment.manage', input.warehouseId);
    const tpl = await this.deps.fulfilmentSettings.get(
      'fulfilment.checklistTemplate',
      input.warehouseId,
    );
    const id = await this.deps.runInTransaction(async (tx) => {
      const w = await this.repo.createWave(tx, {
        batchNo: await this.deps.stockService.nextDayDocNo(tx, 'WV'),
        warehouseId: input.warehouseId,
        name: input.name ?? null,
        method: input.method,
        groupBy: input.groupBy ?? null,
        zoneId: input.zoneId ?? null,
        routeId: input.routeId ?? null,
        cutoffAt: input.cutoffAt == null ? null : new Date(input.cutoffAt),
        assigneeUserId: input.assigneeUserId ?? null,
        createdBy: caller.userId,
      });
      for (const sid of [...new Set(input.shipmentIds)].sort()) {
        const s = await this.fr.lockShipment(tx, sid);
        if (s === null) throw new NotFoundError('Shipment');
        if (s.warehouseId !== input.warehouseId)
          throw new ValidationError([
            { path: 'body.shipmentIds', message: `${s.shipmentNo} is at another warehouse` },
          ]);
        if (s.status !== 'ALLOCATED')
          throw new ConflictError(
            `${s.shipmentNo} is ${s.status}; only allocated orders join a wave`,
            {
              details: { reason: 'NOT_ELIGIBLE', shipmentId: s.id, status: s.status },
            },
          );
        if ((await this.fr.openTaskOf(tx, s.id)) !== null)
          throw new ConflictError(`${s.shipmentNo} already has a pick task or wave`, {
            details: { reason: 'IN_WAVE', shipmentId: s.id },
          });
        await this.fr.createTask(tx, {
          taskNo: await this.deps.stockService.nextDocNo(tx, 'TSK'),
          shipmentId: s.id,
          warehouseId: s.warehouseId,
          type: 'PICK_PACK',
          assigneeUserId: null,
          priority: s.priority,
          deadlineAt: s.slaDueAt,
          checklist: tpl
            .filter((i) => i.key !== 'cold_chain' || s.coldRequired)
            .map((i) => ({ ...i, done: false, doneAt: null, doneBy: null })),
          pickBatchId: w.id,
          createdBy: caller.userId,
        });
        await this.deps.shipmentFlow.note(tx, s, 'WAVE_PLANNED', actorOf(caller), w.batchNo);
      }
      await this.audit(tx, caller, 'fulfilment.wave_created', w, {
        method: input.method,
        orders: input.shipmentIds.length,
      });
      return w.id;
    });
    return this.get(caller, id);
  }

  /**
   * 06.43 release: each order not on hold → ASSIGNED to the wave picker (ZONE: every zone of the
   * wave needs an operator first). Held orders stay ALLOCATED in the wave and are picked after release.
   */
  async release(
    caller: Caller,
    id: string,
    input: { assigneeUserId?: string | null; expectedVersion: number },
  ) {
    const w0 = await this.mustWave(caller, id, 'fulfilment.supervise');
    const notify = await this.deps.runInTransaction(async (tx) => {
      const w = await this.lockWave(tx, w0.id, input.expectedVersion, ['OPEN']);
      const assignee = input.assigneeUserId === undefined ? w.assigneeUserId : input.assigneeUserId;
      if (w.method !== 'ZONE' && assignee === null)
        throw unprocessable('ASSIGNEE_REQUIRED', 'Choose the picker for this wave');
      const members = await this.repo.waveMembers(w.id, tx);
      if (members.length === 0)
        throw new ConflictError('The wave has no orders', { details: { reason: 'EMPTY_WAVE' } });
      const ops = new Map(
        (await this.repo.zones(w.id, tx)).map((z) => [z.zoneId, z.operatorUserId]),
      );
      if (w.method === 'ZONE') {
        const needed = new Map<string, string>();
        for (const list of (
          await this.zonesOf(
            members.map((m) => m.shipmentId),
            tx,
          )
        ).values())
          for (const z of list) needed.set(z.id, z.code);
        const missing = [...needed].filter(([z]) => (ops.get(z) ?? null) === null);
        if (missing.length > 0)
          throw unprocessable(
            'ZONE_OPERATOR_MISSING',
            `Set an operator for zone ${missing.map(([, c]) => c).join(', ')}`,
            { zoneIds: missing.map(([z]) => z) },
          );
      }
      for (const m of [...members].sort((a, b) => a.shipmentId.localeCompare(b.shipmentId))) {
        const s = await this.fr.lockShipment(tx, m.shipmentId);
        if (s === null) continue;
        await this.fr.updateTask(tx, m.taskId, { assigneeUserId: assignee });
        if (s.status === 'ALLOCATED' && !s.holdActive)
          await this.deps.shipmentFlow.move(tx, s, 'ASSIGNED', actorOf(caller), 'WAVE_RELEASED', {
            note: w.batchNo,
          });
      }
      const done = await this.repo.updateWave(tx, w.id, {
        status: 'RELEASED',
        releasedAt: new Date(),
        releasedBy: caller.userId,
        assigneeUserId: assignee,
      });
      await this.audit(tx, caller, 'fulfilment.wave_released', done, { assigneeUserId: assignee });
      const users = new Set([
        ...(assignee === null ? [] : [assignee]),
        ...[...ops.values()].flatMap((u) => (u === null ? [] : [u])),
      ]);
      for (const u of users)
        await this.notice(
          tx,
          done,
          u,
          `Wave ${done.batchNo} released`,
          `${String(members.length)} orders to pick`,
        );
      return users.size;
    });
    this.deps.logger.debug({ waveId: id, notified: notify }, 'wave released');
    return this.get(caller, id);
  }

  /**
   * 06.43 close (supervisor, reason): ASSIGNED → ALLOCATED (task cancelled, slot released);
   * PICKING keeps its task without a picker and its slot is blocked until it is emptied.
   */
  async close(caller: Caller, id: string, input: { reason: string; expectedVersion: number }) {
    const w0 = await this.mustWave(caller, id, 'fulfilment.supervise');
    const out = await this.deps.runInTransaction(async (tx) => {
      const w = await this.lockWave(tx, w0.id, input.expectedVersion, ['RELEASED']);
      const r = await this.takeOut(tx, caller, w, input.reason);
      const done = await this.repo.updateWave(tx, w.id, {
        status: 'CLOSED',
        closedAt: new Date(),
        closedBy: caller.userId,
        closedReason: input.reason,
      });
      await this.audit(tx, caller, 'fulfilment.wave_closed', done, r, input.reason);
      return r;
    });
    return { ...(await this.get(caller, id)), closeResult: out };
  }

  /** 06.43 cancel a planned (OPEN) wave: its tasks are cancelled, orders stay ALLOCATED. */
  async cancel(caller: Caller, id: string, input: { reason: string; expectedVersion: number }) {
    const w0 = await this.mustWave(caller, id, 'fulfilment.supervise');
    await this.deps.runInTransaction(async (tx) => {
      const w = await this.lockWave(tx, w0.id, input.expectedVersion, ['OPEN']);
      await this.takeOut(tx, caller, w, input.reason);
      const done = await this.repo.updateWave(tx, w.id, {
        status: 'CANCELLED',
        closedAt: new Date(),
        closedBy: caller.userId,
        closedReason: input.reason,
      });
      await this.audit(tx, caller, 'fulfilment.wave_cancelled', done, null, input.reason);
    });
    return this.get(caller, id);
  }

  /** Orders leave the wave by status (never by picks: PICKING has no way back). */
  private async takeOut(tx: Tx, caller: Caller, w: WaveRow, reason: string) {
    const members = [...(await this.repo.waveMembers(w.id, tx))].sort((a, b) =>
      a.shipmentId.localeCompare(b.shipmentId),
    );
    const slots = new Map(
      (await this.repo.slotsOfWave(w.id, tx))
        .filter((s) => s.status === 'OPEN' || s.status === 'BLOCKED')
        .map((s) => [s.shipmentId, s]),
    );
    const r = {
      returned: [] as string[],
      unassigned: [] as string[],
      unload: [] as { shipmentNo: string; containerId: string; slotNo: number }[],
    };
    for (const m of members) {
      const s = await this.fr.lockShipment(tx, m.shipmentId);
      if (s === null) continue;
      if (s.status === 'ASSIGNED' || s.status === 'ALLOCATED') {
        await this.fr.cancelTasks(tx, s.id);
        if (s.status === 'ASSIGNED')
          await this.deps.shipmentFlow.move(tx, s, 'ALLOCATED', actorOf(caller), 'WAVE_CLOSED', {
            note: `${w.batchNo}: ${reason}`,
          });
        r.returned.push(s.shipmentNo);
      } else if (s.status === 'PICKING') {
        await this.fr.updateTask(tx, m.taskId, { assigneeUserId: null });
        const slot = slots.get(s.id);
        if (slot !== undefined) {
          await this.repo.setSlot(tx, slot.id, { status: 'BLOCKED', blockReason: 'UNLOAD' });
          r.unload.push({
            shipmentNo: s.shipmentNo,
            containerId: slot.containerId,
            slotNo: slot.slotNo,
          });
        }
        await this.deps.shipmentFlow.note(
          tx,
          s,
          'WAVE_CLOSED',
          actorOf(caller),
          `${w.batchNo}: picker removed`,
        );
        r.unassigned.push(s.shipmentNo);
      }
    }
    return r;
  }

  /** 06.45 zone operator (null clears it); a released wave pushes the new operator. */
  async setZone(
    caller: Caller,
    id: string,
    zoneId: string,
    input: { operatorUserId: string | null },
  ) {
    const w0 = await this.mustWave(caller, id, 'fulfilment.supervise');
    await this.deps.runInTransaction(async (tx) => {
      const w = await this.lockWave(tx, w0.id, null, ['OPEN', 'RELEASED']);
      await this.repo.upsertZone(tx, w.id, zoneId, input.operatorUserId);
      await this.repo.updateWave(tx, w.id, {});
      await this.audit(tx, caller, 'fulfilment.wave_zone_set', w, {
        zoneId,
        operatorUserId: input.operatorUserId,
      });
      if (w.status === 'RELEASED' && input.operatorUserId !== null)
        await this.notice(
          tx,
          w,
          input.operatorUserId,
          `Wave ${w.batchNo}: zone assigned`,
          'Pick the lines of your zone',
        );
    });
    return this.get(caller, id);
  }

  /** 06.46–06.48 put orders of the wave into cart / put-wall slots (one order per slot). */
  async assignSlots(
    caller: Caller,
    id: string,
    input: { containerId: string; slots: { shipmentId: string; slotNo: number }[] },
  ) {
    const w0 = await this.mustWave(caller, id, 'fulfilment.manage');
    await this.deps.runInTransaction(async (tx) => {
      const w = await this.lockWave(tx, w0.id, null, ['OPEN', 'RELEASED']);
      const c = await this.repo.lockContainer(tx, input.containerId);
      if (c?.warehouseId !== w.warehouseId) throw new NotFoundError('Container');
      if (!c.active)
        throw new ConflictError('The container is inactive', { details: { reason: 'INACTIVE' } });
      if (CONTAINER_OF[w.method ?? ''] !== c.type)
        throw unprocessable('WRONG_CONTAINER', `A ${w.method ?? ''} wave does not use a ${c.type}`);
      const members = new Map(
        (await this.repo.waveMembers(w.id, tx)).map((m) => [m.shipmentId, m]),
      );
      for (const x of [...input.slots].sort((a, b) => a.slotNo - b.slotNo)) {
        const m = members.get(x.shipmentId);
        if (m === undefined)
          throw new ValidationError([
            { path: 'body.slots', message: 'the order is not in this wave' },
          ]);
        if (x.slotNo > c.slotCount)
          throw new ValidationError([
            {
              path: 'body.slots',
              message: `slot ${String(x.slotNo)} does not exist (1–${String(c.slotCount)})`,
            },
          ]);
        const live = await this.repo.lockLiveSlot(tx, c.id, x.slotNo);
        if (live !== null) {
          if (live.shipmentId === x.shipmentId && live.pickBatchId === w.id) continue;
          throw new ConflictError(`Slot ${String(x.slotNo)} is in use`, {
            details: { reason: 'SLOT_TAKEN', slotNo: x.slotNo, status: live.status },
          });
        }
        await this.repo.createSlot(tx, {
          containerId: c.id,
          slotNo: x.slotNo,
          pickBatchId: w.id,
          shipmentId: x.shipmentId,
          warehouseId: w.warehouseId,
          ...(m.holdActive ? { status: 'BLOCKED', blockReason: 'HOLD' } : {}),
          assignedBy: caller.userId,
        });
      }
      await this.audit(tx, caller, 'fulfilment.wave_slots_assigned', w, {
        containerId: c.id,
        slots: input.slots.length,
      });
    });
    return this.get(caller, id);
  }

  /** 06.47 consolidate: each OPEN slot's order PICKING → PACKING (own tx each); held / unpicked are skipped. */
  async consolidate(caller: Caller, id: string, input: { containerId?: string }) {
    const w = await this.mustWave(caller, id, 'fulfilment.manage');
    if (w.status !== 'RELEASED')
      throw new ConflictError(`A ${w.status} wave cannot be consolidated`, {
        details: { reason: 'INVALID_STATE' },
      });
    const open = (await this.repo.slotsOfWave(w.id)).filter(
      (s) =>
        s.status === 'OPEN' &&
        (input.containerId === undefined || s.containerId === input.containerId),
    );
    const done: { shipmentId: string; slotNo: number }[] = [];
    const skipped: { shipmentId: string; slotNo: number; reason: string }[] = [];
    for (const slot of open) {
      try {
        await this.deps.runInTransaction(async (tx) => {
          const s = await this.fr.lockShipment(tx, slot.shipmentId);
          if (s === null) throw new NotFoundError('Shipment');
          caller.access.require('fulfilment.manage', s.warehouseId);
          const cur = await this.repo.lockLiveSlot(tx, slot.containerId, slot.slotNo);
          if (cur?.id !== slot.id || cur.status !== 'OPEN')
            throw new ConflictError('The slot changed', { details: { reason: 'SLOT_CHANGED' } });
          if (s.status === 'PICKING')
            await this.deps.fulfilmentFloor.pickCompleteInTx(tx, caller, s);
          else if (IN_PICK.includes(s.status) || s.status === 'CANCELLED')
            throw new ConflictError('Not picked yet', { details: { reason: 'NOT_PICKED' } });
          await this.repo.setSlot(tx, slot.id, {
            status: 'CONSOLIDATED',
            consolidatedAt: new Date(),
          });
        });
        done.push({ shipmentId: slot.shipmentId, slotNo: slot.slotNo });
      } catch (err) {
        if (!(err instanceof AppError) || err.statusCode >= 500) throw err;
        skipped.push({
          shipmentId: slot.shipmentId,
          slotNo: slot.slotNo,
          reason: (err.details as { reason?: string } | null)?.reason ?? err.message,
        });
      }
    }
    return { waveId: w.id, consolidated: done, skipped };
  }

  /**
   * After commit of a move to PACKING / CANCELLED (flow hook): close the shipment's RELEASED wave
   * once none of its orders is still to pick. Own tx, wave lock first (no lock inversion).
   */
  afterMove(tx: Tx, shipmentId: string): void {
    afterCommit(tx, () => {
      void this.autoClose(shipmentId).catch((err: unknown) => {
        this.deps.logger.warn({ err, shipmentId }, 'wave auto-close failed');
      });
    });
  }

  async autoClose(shipmentId: string): Promise<boolean> {
    const waveId = await this.repo.waveOf(shipmentId);
    if (waveId === null) return false;
    return this.deps.runInTransaction(async (tx) => {
      const w = await this.repo.lockWave(tx, waveId);
      if (w?.status !== 'RELEASED') return false;
      const members = await this.repo.waveMembers(w.id, tx);
      if (members.some((m) => IN_PICK.includes(m.status))) return false;
      await this.repo.updateWave(tx, w.id, {
        status: 'CLOSED',
        closedAt: new Date(),
        closedReason: 'All orders picked',
      });
      return true;
    });
  }

  // ── 06.46 containers (carts, put-walls) ──

  async containers(caller: Caller, q: { warehouseId?: string; type?: string; active?: boolean }) {
    const scope = this.deps.fulfilmentQueries.scope(caller, q.warehouseId);
    const rows = await this.repo.containers(scope, q);
    const live = await this.repo.liveSlots(rows.map((r) => r.id));
    return {
      items: rows.map((c) =>
        this.containerView(
          c,
          live.filter((s) => s.containerId === c.id),
        ),
      ),
    };
  }

  async container(caller: Caller, id: string) {
    const c = await this.repo.container(id);
    if (c === null) throw new NotFoundError('Container');
    caller.access.require('fulfilment.view', c.warehouseId);
    return this.containerView(c, await this.repo.liveSlots([c.id]));
  }

  async createContainer(
    caller: Caller,
    input: {
      warehouseId: string;
      code: string;
      type: 'CART' | 'PUT_WALL';
      slotCount: number;
      note?: string | null;
    },
  ) {
    caller.access.require('warehouse.configure', input.warehouseId);
    const c = await this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.createContainer(tx, {
        warehouseId: input.warehouseId,
        code: input.code.trim().toUpperCase(),
        type: input.type,
        slotCount: input.slotCount,
        note: input.note ?? null,
        createdBy: caller.userId,
      });
      await this.auditContainer(tx, caller, 'fulfilment.container_created', row);
      return row;
    });
    return this.containerView(c, []);
  }

  async patchContainer(
    caller: Caller,
    id: string,
    input: { slotCount?: number; active?: boolean; note?: string | null; expectedVersion: number },
  ) {
    const c0 = await this.repo.container(id);
    if (c0 === null) throw new NotFoundError('Container');
    caller.access.require('warehouse.configure', c0.warehouseId);
    const c = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.repo.lockContainer(tx, id);
      if (cur === null) throw new NotFoundError('Container');
      if (cur.version !== input.expectedVersion)
        throw new ConflictError('The container changed', {
          details: { reason: 'VERSION_CONFLICT' },
        });
      const live = await this.repo.liveSlots([id], tx);
      if (input.active === false && live.length > 0)
        throw new ConflictError('Empty the container first', {
          details: { reason: 'CONTAINER_IN_USE', slots: live.map((s) => s.slotNo) },
        });
      const count = input.slotCount;
      if (count !== undefined && live.some((s) => s.slotNo > count))
        throw new ConflictError('A slot above the new count is in use', {
          details: { reason: 'CONTAINER_IN_USE' },
        });
      const row = await this.repo.updateContainer(tx, id, {
        ...(input.slotCount === undefined ? {} : { slotCount: input.slotCount }),
        ...(input.active === undefined ? {} : { active: input.active }),
        ...(input.note === undefined ? {} : { note: input.note }),
      });
      await this.auditContainer(tx, caller, 'fulfilment.container_updated', row);
      return { row, live };
    });
    return this.containerView(c.row, c.live);
  }

  /** A supervisor confirms a blocked (UNLOAD) slot was emptied → RELEASED (free for a new order). */
  async emptySlot(
    caller: Caller,
    containerId: string,
    slotNo: number,
    input: { note?: string | null },
  ) {
    const c0 = await this.repo.container(containerId);
    if (c0 === null) throw new NotFoundError('Container');
    caller.access.require('fulfilment.supervise', c0.warehouseId);
    const slot = await this.deps.runInTransaction(async (tx) => {
      const s = await this.repo.lockLiveSlot(tx, containerId, slotNo);
      if (s?.status !== 'BLOCKED' || s.blockReason !== 'UNLOAD')
        throw new ConflictError('Only a slot waiting to be emptied can be confirmed', {
          details: { reason: 'NOT_UNLOAD' },
        });
      const row = await this.repo.setSlot(tx, s.id, {
        status: 'RELEASED',
        releasedAt: new Date(),
        releasedBy: caller.userId,
      });
      await this.deps.auditService.record(
        tx,
        { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
        {
          action: 'fulfilment.slot_emptied',
          targetType: 'pick_container',
          targetId: containerId,
          after: { slotNo, shipmentId: s.shipmentId },
          reason: input.note ?? null,
        },
      );
      return row;
    });
    return this.slotView(slot);
  }

  // ── helpers ──

  private async mustWave(caller: Caller, id: string, key: string) {
    const w = await this.repo.wave(id);
    if (w?.method == null) throw new NotFoundError('Wave');
    caller.access.require(key, w.warehouseId);
    return w;
  }

  private async lockWave(
    tx: Tx,
    id: string,
    expectedVersion: number | null,
    states: readonly string[],
  ) {
    const w = await this.repo.lockWave(tx, id);
    if (w === null) throw new NotFoundError('Wave');
    if (!states.includes(w.status))
      throw new ConflictError(`The wave is ${w.status}`, {
        details: { reason: 'INVALID_STATE', status: w.status },
      });
    if (expectedVersion !== null && w.version !== expectedVersion)
      throw new ConflictError('The wave changed', { details: { reason: 'VERSION_CONFLICT' } });
    return w;
  }

  /** Zones (from the bins of the open allocations) per shipment. */
  private async zonesOf(shipmentIds: readonly string[], tx?: Tx) {
    const rows = await this.repo.binsOfShipments(shipmentIds);
    const locs = await this.deps.storageService.binLocations(
      rows.map((r) => r.binId),
      tx,
    );
    const out = new Map<string, { id: string; code: string; name: string }[]>();
    for (const r of rows) {
      const l = locs.get(r.binId);
      if (l === undefined) continue;
      const list = out.get(r.shipmentId) ?? [];
      if (!list.some((z) => z.id === l.zoneId))
        list.push({ id: l.zoneId, code: l.zoneCode, name: l.zoneName });
      out.set(r.shipmentId, list);
    }
    return out;
  }

  private async views(rows: readonly WaveRow[]) {
    if (rows.length === 0) return [];
    const [totals, names, routes] = await Promise.all([
      this.repo.waveTotals(rows.map((r) => r.id)),
      this.deps.authClient
        .contacts(rows.flatMap((r) => (r.assigneeUserId === null ? [] : [r.assigneeUserId])))
        .catch(() => new Map<string, { fullName: string | null }>()),
      this.deps.dispatchService.routeNames(
        rows.flatMap((r) => (r.routeId === null ? [] : [r.routeId])),
      ),
    ]);
    const t = new Map(totals.map((x) => [x.waveId, x]));
    return rows.map((w) => {
      const x = t.get(w.id);
      return {
        id: w.id,
        waveNo: w.batchNo,
        name: w.name,
        warehouseId: w.warehouseId,
        method: w.method,
        groupBy: w.groupBy,
        status: w.status,
        zoneId: w.zoneId,
        routeId: w.routeId,
        routeName: w.routeId === null ? null : (routes.get(w.routeId) ?? null),
        cutoffAt: w.cutoffAt,
        assignee:
          w.assigneeUserId === null
            ? null
            : { userId: w.assigneeUserId, name: names.get(w.assigneeUserId)?.fullName ?? null },
        orders: x?.orders ?? 0,
        openOrders: x?.open ?? 0,
        units: x?.units ?? 0,
        picked: x?.picked ?? 0,
        progressPct:
          (x?.units ?? 0) === 0 ? 0 : Math.round(((x?.picked ?? 0) / (x?.units ?? 1)) * 100),
        createdAt: w.createdAt,
        releasedAt: w.releasedAt,
        closedAt: w.closedAt,
        closedReason: w.closedReason,
        version: w.version,
      };
    });
  }

  private slotView(s: SlotRow) {
    return {
      id: s.id,
      containerId: s.containerId,
      slotNo: s.slotNo,
      pickBatchId: s.pickBatchId,
      shipmentId: s.shipmentId,
      status: s.status,
      blockReason: s.blockReason,
      assignedAt: s.assignedAt,
      consolidatedAt: s.consolidatedAt,
      releasedAt: s.releasedAt,
    };
  }

  private containerView(c: ContainerRow, live: readonly SlotRow[]) {
    return {
      id: c.id,
      warehouseId: c.warehouseId,
      code: c.code,
      type: c.type,
      slotCount: c.slotCount,
      active: c.active,
      note: c.note,
      inUse: live.filter((s) => s.status === 'OPEN').length,
      blocked: live.filter((s) => s.status === 'BLOCKED').length,
      free: c.slotCount - live.length,
      slots: live.map((s) => this.slotView(s)),
      version: c.version,
    };
  }

  private async notice(tx: Tx, w: WaveRow, userId: string, title: string, body: string) {
    await emitWarehouseEvent(
      tx,
      'warehouse.user_notice.v1',
      {
        userId,
        warehouseId: w.warehouseId,
        kind: 'WAVE',
        refNo: w.batchNo,
        title,
        body,
        deepLink: `/picking/waves/${w.id}`,
      },
      `${w.id}:${userId}:${String(w.version)}`,
    );
  }

  private async audit(
    tx: Tx,
    caller: Caller,
    action: string,
    w: WaveRow,
    after: unknown,
    reason: string | null = null,
  ) {
    await this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      {
        action,
        targetType: 'pick_wave',
        targetId: w.id,
        after: {
          waveNo: w.batchNo,
          status: w.status,
          ...(after as Record<string, unknown> | null),
        },
        reason,
      },
    );
  }

  private async auditContainer(tx: Tx, caller: Caller, action: string, c: ContainerRow) {
    await this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      {
        action,
        targetType: 'pick_container',
        targetId: c.id,
        after: { code: c.code, type: c.type, slotCount: c.slotCount, active: c.active },
        reason: null,
      },
    );
  }
}
