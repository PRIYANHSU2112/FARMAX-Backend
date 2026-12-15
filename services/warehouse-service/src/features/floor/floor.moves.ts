import { NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import { decodeCursor, encodeCursor, offsetOf } from '../../middleware/paging.js';
import { istRange } from '../../middleware/range.js';
import type { StockMove } from '../stock/index.js';
import type { TaskRow } from './floor.repository.js';
import {
  DOC_KIND,
  OPEN_STATUSES,
  type TaskStatus,
  conflict,
  unprocessable,
} from './floor.rules.js';

type MoveKind = 'REPLENISH' | 'BIN_TRANSFER';
const NAME: Record<MoveKind, string> = {
  REPLENISH: 'Replenishment task',
  BIN_TRANSFER: 'Bin transfer',
};
const REF: Record<MoveKind, string> = { REPLENISH: 'REPLENISH', BIN_TRANSFER: 'BIN_TRANSFER' };

export interface ReplenishInput {
  warehouseId: string;
  destBinId: string;
  variantId?: string;
  sourceBinId?: string;
  qty?: number;
}

export interface TransferInput {
  warehouseId: string;
  sourceBinId: string;
  destBinId: string;
  /** One batch (older callers) … */
  batchId?: string;
  qty?: number;
  /** … or D-78 C26: several batches of the source bin in one transfer (one BT task each, one tx). */
  lines?: { batchId: string; qty: number }[];
  remarks?: string;
}

/**
 * D-74 W8 replenishment (RP, 02.103–02.107) and bin transfer (BT, 02.108–02.113): AVAILABLE
 * (released) stock from one bin to another. Destination capacity is held while the task is open;
 * scan source → scan destination → complete = engine BIN_MOVE with the RP / BT ref, both bins
 * locked. The replenishment job raises one open task per PICK_FACE bin + SKU below its min.
 */
export class FloorMoves {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'floorRepository'
      | 'floorCompat'
      | 'floorPutaway'
      | 'runInTransaction'
      | 'auditService'
      | 'warehousesService'
      | 'stockService'
      | 'stockBins'
      | 'stockEngine'
      | 'stockUnits'
      | 'storageService'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.floorRepository;
  }

  // ── create ──

  async createReplenish(caller: Caller, input: ReplenishInput, key: string) {
    const prior = await this.repo.byKey('createKey', key);
    if (prior !== null) return this.get(caller, 'REPLENISH', prior.id);
    await this.deps.warehousesService.requireVisible(caller, input.warehouseId, 'floor.move');
    const [dest] = await this.deps.storageService.compatBins(input.warehouseId, [input.destBinId]);
    if (dest === undefined) throw new NotFoundError('Bin');
    const variantId = input.variantId ?? dest.fixedVariantId;
    if (variantId === null)
      throw unprocessable('VARIANT_REQUIRED', 'Give the SKU (the bin has no fixed SKU)');
    const plan = await this.plan(input.warehouseId, dest, variantId, input.sourceBinId, input.qty);
    const id = await this.create(
      caller,
      'REPLENISH',
      { ...plan, warehouseId: input.warehouseId, variantId, destBinId: dest.id },
      key,
    );
    return this.get(caller, 'REPLENISH', id);
  }

  async createTransfer(caller: Caller, input: TransferInput, key: string) {
    if (input.lines !== undefined) return this.createTransferLines(caller, input, input.lines, key);
    const prior = await this.repo.byKey('createKey', key);
    if (prior !== null) return this.get(caller, 'BIN_TRANSFER', prior.id);
    await this.deps.warehousesService.requireVisible(caller, input.warehouseId, 'floor.move');
    if (input.sourceBinId === input.destBinId)
      throw unprocessable('SAME_BIN', 'Source and destination are the same bin');
    const [batch] = await this.deps.stockService.batchRows([input.batchId ?? '']);
    if (batch === undefined) throw new NotFoundError('Batch');
    const id = await this.create(
      caller,
      'BIN_TRANSFER',
      {
        warehouseId: input.warehouseId,
        variantId: batch.variantId,
        batchId: batch.id,
        sourceBinId: input.sourceBinId,
        destBinId: input.destBinId,
        qty: input.qty ?? 0,
        note: input.remarks ?? null,
      },
      key,
    );
    return this.get(caller, 'BIN_TRANSFER', id);
  }

  /** D-78 C26: all lines or none (one tx); task i carries create key `<key>:<i>`, so a replay returns the same tasks. */
  private async createTransferLines(caller: Caller, input: TransferInput, lines: readonly { batchId: string; qty: number }[], key: string) {
    const keys = lines.map((_, i) => `${key}:${String(i)}`);
    const prior = await this.repo.byKey('createKey', keys[0] ?? key);
    if (prior !== null) {
      const ids = (await Promise.all(keys.map((k) => this.repo.byKey('createKey', k)))).flatMap((t) => (t === null ? [] : [t.id]));
      return { lines: await Promise.all(ids.map((id) => this.get(caller, 'BIN_TRANSFER', id))), remarks: input.remarks ?? null };
    }
    await this.deps.warehousesService.requireVisible(caller, input.warehouseId, 'floor.move');
    if (input.sourceBinId === input.destBinId)
      throw unprocessable('SAME_BIN', 'Source and destination are the same bin');
    const batches = new Map((await this.deps.stockService.batchRows(lines.map((l) => l.batchId))).map((b) => [b.id, b]));
    const missing = lines.find((l) => !batches.has(l.batchId));
    if (missing !== undefined) throw new NotFoundError('Batch');
    const ids = await this.deps.runInTransaction(async (tx) => {
      const out: string[] = [];
      for (const [i, l] of lines.entries()) {
        const b = batches.get(l.batchId);
        if (b === undefined) throw new NotFoundError('Batch');
        out.push(
          await this.insertTask(
            tx,
            caller,
            'BIN_TRANSFER',
            { warehouseId: input.warehouseId, variantId: b.variantId, batchId: b.id, sourceBinId: input.sourceBinId, destBinId: input.destBinId, qty: l.qty, note: input.remarks ?? null },
            keys[i] ?? null,
          ),
        );
      }
      return out;
    });
    return { lines: await Promise.all(ids.map((id) => this.get(caller, 'BIN_TRANSFER', id))), remarks: input.remarks ?? null };
  }

  /** Replenishment source (FEFO AVAILABLE outside the destination) and quantity (up to max). */
  private async plan(
    warehouseId: string,
    dest: { id: string; minQty: number | null; maxQty: number | null },
    variantId: string,
    sourceBinId: string | undefined,
    qty: number | undefined,
  ) {
    const current =
      (await this.deps.stockBins.availableOf([{ binId: dest.id, variantId }])).get(
        `${dest.id}|${variantId}`,
      ) ?? 0;
    const sources = (await this.deps.stockBins.sources(warehouseId, variantId, dest.id)).filter(
      (s) => sourceBinId === undefined || s.binId === sourceBinId,
    );
    const src = sources[0];
    if (src === undefined)
      throw conflict('NO_SOURCE_STOCK', 'No released stock of this SKU in another bin');
    const want = qty ?? (dest.maxQty ?? (dest.minQty ?? 0) * 2) - current;
    if (want <= 0) throw unprocessable('QTY_REQUIRED', 'The bin is at its max; give a quantity');
    return { batchId: src.batchId, sourceBinId: src.binId, qty: Math.min(want, src.available) };
  }

  private async create(
    caller: Caller | null,
    kind: MoveKind,
    p: {
      warehouseId: string;
      variantId: string;
      batchId: string;
      sourceBinId: string;
      destBinId: string;
      qty: number;
      note?: string | null;
    },
    key: string | null,
  ): Promise<string> {
    return this.deps.runInTransaction((tx) => this.insertTask(tx, caller, kind, p, key));
  }

  private async insertTask(
    tx: Tx,
    caller: Caller | null,
    kind: MoveKind,
    p: { warehouseId: string; variantId: string; batchId: string; sourceBinId: string; destBinId: string; qty: number; note?: string | null },
    key: string | null,
  ): Promise<string> {
    {
      await this.deps.storageService.lockBins(tx, [p.sourceBinId, p.destBinId], 'UPDATE');
      const src = await this.source(tx, p.warehouseId, p.batchId, p.sourceBinId, p.qty);
      const dest = await this.deps.floorCompat.require(
        {
          warehouseId: p.warehouseId,
          variantId: p.variantId,
          batchId: p.batchId,
          qty: p.qty,
          intent: 'STORE',
          binId: p.destBinId,
        },
        tx,
        'INCOMPATIBLE_DESTINATION',
      );
      const id = uuidv7();
      const taskNo = await this.deps.stockService.nextDocNo(tx, DOC_KIND[kind]);
      const n = await this.repo.createTasks(tx, [
        {
          id,
          taskNo,
          kind,
          warehouseId: p.warehouseId,
          variantId: p.variantId,
          batchId: p.batchId,
          ownerType: src.ownerType,
          vendorId: src.vendorId,
          sourceBinId: p.sourceBinId,
          destBinId: p.destBinId,
          qty: p.qty,
          allocatedBinId: p.destBinId,
          allocatedQty: p.qty,
          storageClass: dest.row.rack.zone.temperatureClass,
          status: caller === null ? 'OPEN' : 'ASSIGNED',
          assigneeId: caller?.userId ?? null,
          assignedAt: caller === null ? null : new Date(),
          createKey: key,
          createdBy: caller?.userId ?? null,
          note: p.note ?? null,
        },
      ]);
      if (n === 0)
        throw conflict('REPLENISH_OPEN', 'This bin already has an open replenishment for the SKU');
      await this.deps.auditService.record(tx, actor(caller), {
        action: kind === 'REPLENISH' ? 'replenish.created' : 'bin_transfer.created',
        targetType: 'floor_task',
        targetId: id,
        after: { taskNo, ...p },
      });
      return id;
    }
  }

  /** The source position (largest AVAILABLE of the batch in the bin), locked; 409 when short. */
  private async source(tx: Tx, warehouseId: string, batchId: string, binId: string, qty: number) {
    const rows = await this.deps.stockBins.lockAt(tx, warehouseId, batchId, binId);
    const p = [...rows].sort((a, b) => b.available - a.available)[0];
    if (p === undefined || p.available < qty)
      throw conflict(
        'INSUFFICIENT_STOCK',
        `Only ${p?.available ?? 0} released units are in the source bin`,
        { available: p?.available ?? 0 },
      );
    return p;
  }

  /** Job: one open task per PICK_FACE bin + fixed SKU below its min (system-created). */
  async autoReplenish(warehouseId: string): Promise<number> {
    const bins = (await this.deps.storageService.compatBins(warehouseId, null)).filter(
      (b) =>
        b.binType === 'PICK_FACE' &&
        b.status === 'ACTIVE' &&
        b.fixedVariantId !== null &&
        b.minQty !== null,
    );
    if (bins.length === 0) return 0;
    const avail = await this.deps.stockBins.availableOf(
      bins.map((b) => ({ binId: b.id, variantId: b.fixedVariantId ?? '' })),
    );
    let created = 0;
    for (const b of bins) {
      const variantId = b.fixedVariantId ?? '';
      if ((avail.get(`${b.id}|${variantId}`) ?? 0) >= (b.minQty ?? 0)) continue;
      try {
        const plan = await this.plan(warehouseId, b, variantId, undefined, undefined);
        await this.create(
          null,
          'REPLENISH',
          { ...plan, warehouseId, variantId, destBinId: b.id },
          null,
        );
        created += 1;
      } catch (err) {
        // No source, already open, or the bin cannot take it now: the next drain tries again.
        this.deps.logger.debug({ err, binId: b.id }, 'auto replenishment skipped');
      }
    }
    return created;
  }

  // ── reads ──

  async list(
    caller: Caller,
    kind: MoveKind,
    f: { warehouseId?: string; status?: string; from?: string; to?: string; cursor?: string; page?: number; limit: number },
  ) {
    if (f.warehouseId !== undefined) caller.access.require('inventory.view', f.warehouseId);
    const after = decodeCursor(f.cursor) as [string, string] | null;
    const range = istRange(f.from, f.to, false);
    const offset = offsetOf(f);
    const scope = caller.access.scope('inventory.view');
    const filter = {
      kind,
      ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
      ...(f.status === undefined
        ? {}
        : {
            statuses:
              f.status === 'OPEN_ALL' ? OPEN_STATUSES : (f.status.split(',') as TaskStatus[]),
          }),
      ...(range.from === undefined ? {} : { from: range.from, to: range.to }),
    };
    const [rows, total] = await Promise.all([
      this.repo.list(scope, { ...filter, limit: f.limit, ...(offset === null ? {} : { offset }), ...(after === null ? {} : { after }) }),
      offset === null ? undefined : this.repo.countTasks(scope, filter),
    ]);
    const page = rows.slice(0, f.limit);
    const last = page.at(-1);
    return {
      ...(f.page === undefined ? {} : { page: f.page }),
      ...(total === undefined ? {} : { total: Math.min(total, 10_000), totalIsEstimate: total > 10_000 }),
      items: await this.withCards(page),
      nextCursor:
        rows.length > f.limit && last !== undefined
          ? encodeCursor([last.createdAt.toISOString(), last.id])
          : null,
      limit: f.limit,
    };
  }

  async get(caller: Caller, kind: MoveKind, id: string) {
    const t = await this.must(caller, kind, id, 'inventory.view');
    const [v] = await this.withCards([t]);
    const scans = await this.repo.scans(t.id, 20);
    return {
      ...v,
      sourceScanned: t.sourceScannedAt !== null,
      scans: scans.map((s) => ({
        at: s.createdAt.toISOString(),
        step: s.step,
        code: s.code,
        ok: s.ok,
        reason: s.reason,
        qty: s.qty,
      })),
    };
  }

  /** Task rows + the min-max card (source available, destination now / min / max, after). */
  private async withCards(rows: readonly TaskRow[]) {
    const views = await this.deps.floorPutaway.views(rows);
    const destIds = rows.flatMap((r) => (r.destBinId === null ? [] : [r.destBinId]));
    const wh = rows[0]?.warehouseId;
    const [bins, avail] = await Promise.all([
      wh === undefined ? [] : this.deps.storageService.compatBins(wh, destIds),
      this.deps.stockBins.availableOf(
        rows.flatMap((r) => [
          ...(r.destBinId === null ? [] : [{ binId: r.destBinId, variantId: r.variantId }]),
          ...(r.sourceBinId === null ? [] : [{ binId: r.sourceBinId, variantId: r.variantId }]),
        ]),
      ),
    ]);
    const binById = new Map(bins.map((b) => [b.id, b]));
    return rows.map((r, i) => {
      const dest = r.destBinId === null ? undefined : binById.get(r.destBinId);
      const destCurrent =
        r.destBinId === null ? 0 : (avail.get(`${r.destBinId}|${r.variantId}`) ?? 0);
      return {
        ...views[i],
        card: {
          sourceAvailable:
            r.sourceBinId === null ? 0 : (avail.get(`${r.sourceBinId}|${r.variantId}`) ?? 0),
          destCurrent,
          destMin: dest?.minQty ?? null,
          destMax: dest?.maxQty ?? null,
          afterQty: destCurrent + (r.status === 'DONE' ? 0 : r.qty - r.movedQty),
        },
      };
    });
  }

  // ── scan source / destination ──

  async scanSource(
    caller: Caller,
    kind: MoveKind,
    id: string,
    input: { binCode: string; codes?: string[] },
  ) {
    const t = await this.must(caller, kind, id, 'floor.move');
    const code = input.binCode.trim().toUpperCase();
    const binId = await this.deps.storageService.binByCode(t.warehouseId, code);
    if (binId !== t.sourceBinId) {
      await this.repo.insertScan(null, {
        taskId: t.id,
        step: 'SOURCE',
        code,
        method: 'SCAN',
        kind: 'BIN',
        ok: false,
        reason: 'BIN_MISMATCH',
        userId: caller.userId,
      });
      throw unprocessable('BIN_MISMATCH', `Scanned ${code}; take the stock from the source bin`, {
        actual: code,
      });
    }
    const [batch] = await this.deps.stockService.batchRows([t.batchId]);
    const codes = [...new Set((input.codes ?? []).map((c) => c.trim().toUpperCase()))];
    if (batch?.serialized === true) {
      if (codes.length !== t.qty - t.movedQty)
        throw unprocessable(
          'UNITS_REQUIRED',
          `Scan the ${t.qty - t.movedQty} unit QR codes you take`,
        );
      const units = await this.deps.stockUnits.byCodes(codes);
      const bad = units.find(
        (u) => u.batchId !== t.batchId || u.binId !== t.sourceBinId || u.status !== 'AVAILABLE',
      );
      if (units.length !== codes.length || bad !== undefined)
        throw unprocessable(
          'QR_MISMATCH',
          `${bad?.qrCode ?? 'A code'} is not released stock of this batch in the source bin`,
          { mismatch: 'WRONG_UNIT' },
        );
    }
    await this.deps.runInTransaction(async (tx) => {
      const x = await this.lockOpen(tx, t.id);
      if (x.assigneeId !== null && x.assigneeId !== caller.userId)
        throw conflict('TASK_TAKEN', `${x.taskNo} is assigned to another operator`);
      if (codes.length > 0 && batch?.serialized === true) {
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
      }
      await this.repo.updateTask(tx, x.id, {
        status: 'IN_PROGRESS',
        assigneeId: caller.userId,
        startedAt: x.startedAt ?? new Date(),
        sourceScannedAt: new Date(),
        scannedQty: x.qty - x.movedQty,
      });
      await this.repo.insertScan(tx, {
        taskId: x.id,
        step: 'SOURCE',
        code,
        method: 'SCAN',
        kind: 'BIN',
        qty: x.qty - x.movedQty,
        ok: true,
        userId: caller.userId,
      });
    });
    return this.get(caller, kind, id);
  }

  async scanDestination(caller: Caller, kind: MoveKind, id: string, input: { binCode: string }) {
    const t = await this.must(caller, kind, id, 'floor.move');
    const code = input.binCode.trim().toUpperCase();
    const binId = await this.deps.storageService.binByCode(t.warehouseId, code);
    const ok = binId === t.destBinId;
    await this.deps.runInTransaction(async (tx) => {
      const x = await this.lockOpen(tx, t.id);
      if (x.sourceScannedAt === null)
        throw conflict('SOURCE_NOT_SCANNED', 'Scan the source bin first');
      await this.repo.insertScan(tx, {
        taskId: x.id,
        step: 'DEST',
        code,
        method: 'SCAN',
        kind: 'BIN',
        ok,
        reason: ok ? null : 'BIN_MISMATCH',
        userId: caller.userId,
      });
      if (ok) await this.repo.updateTask(tx, x.id, { binVerifiedAt: new Date() });
    });
    if (!ok)
      throw unprocessable(
        'BIN_MISMATCH',
        `Scanned ${code}; this task goes to its destination bin`,
        { actual: code },
      );
    return this.get(caller, kind, id);
  }

  // ── complete / cancel ──

  async complete(caller: Caller, kind: MoveKind, id: string, input: { qty?: number }, key: string) {
    const prior = await this.repo.byKey('confirmKey', key);
    if (prior !== null) return this.get(caller, kind, prior.id);
    const t0 = await this.must(caller, kind, id, 'floor.move');
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockOpen(tx, t0.id);
      if (t.assigneeId !== caller.userId)
        throw conflict('TASK_TAKEN', `${t.taskNo} is assigned to another operator`);
      if (
        t.sourceScannedAt === null ||
        t.binVerifiedAt === null ||
        t.sourceBinId === null ||
        t.destBinId === null
      )
        throw conflict('STEPS_PENDING', 'Scan the source and the destination bin first');
      const qty = input.qty ?? t.qty - t.movedQty;
      if (qty > t.qty - t.movedQty)
        throw unprocessable('EXCESS_QTY', `At most ${t.qty - t.movedQty} units`);
      await this.deps.storageService.lockBins(tx, [t.sourceBinId, t.destBinId], 'UPDATE');
      await this.deps.floorCompat.require(
        {
          warehouseId: t.warehouseId,
          variantId: t.variantId,
          batchId: t.batchId,
          qty,
          intent: 'STORE',
          binId: t.destBinId,
          exceptTaskId: t.id,
        },
        tx,
        'INCOMPATIBLE_DESTINATION',
      );
      const src = (
        await this.deps.stockBins.lockAt(tx, t.warehouseId, t.batchId, t.sourceBinId)
      ).find((p) => p.ownerType === t.ownerType && p.vendorId === t.vendorId);
      if (src === undefined || src.available < qty)
        throw conflict(
          'INSUFFICIENT_STOCK',
          `Only ${src?.available ?? 0} released units are in the source bin`,
          { available: src?.available ?? 0 },
        );
      const codes = await this.repo.claimsOf(t.id, tx);
      if (codes.length > 0 && codes.length !== qty)
        throw unprocessable('UNITS_REQUIRED', 'A partial move of unit QR stock needs a new task');
      const move: StockMove = {
        type: 'BIN_MOVE',
        from: 'AVAILABLE',
        to: 'AVAILABLE',
        qty,
        source: { id: src.id },
        target: {
          warehouseId: t.warehouseId,
          variantId: t.variantId,
          batchId: t.batchId,
          binId: t.destBinId,
          ownerType: t.ownerType,
          vendorId: t.vendorId,
        },
        ...(codes.length > 0 ? { unitCodes: codes } : {}),
      };
      await this.deps.stockEngine.apply(tx, [move], {
        commandId: uuidv7(),
        kind: 'BIN_MOVE',
        refType: REF[kind],
        refId: t.id,
        refNo: t.taskNo,
        reason: null,
        actorUserId: caller.userId,
        requestId: caller.requestId,
        enforce: 'none',
      });
      await this.repo.releaseClaims(tx, t.id);
      await this.repo.updateTask(tx, t.id, {
        status: 'DONE',
        movedQty: t.movedQty + qty,
        allocatedQty: 0,
        completedAt: new Date(),
        completedBy: caller.userId,
        confirmKey: key,
      });
      await this.deps.auditService.record(tx, actor(caller), {
        action: kind === 'REPLENISH' ? 'replenish.completed' : 'bin_transfer.confirmed',
        targetType: 'floor_task',
        targetId: t.id,
        after: { taskNo: t.taskNo, qty, from: t.sourceBinId, to: t.destBinId },
      });
    });
    return this.get(caller, kind, id);
  }

  async cancel(caller: Caller, kind: MoveKind, id: string, reason: string) {
    const t0 = await this.must(caller, kind, id, 'floor.move');
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockOpen(tx, t0.id);
      await this.repo.releaseClaims(tx, t.id);
      await this.repo.updateTask(tx, t.id, {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: caller.userId,
        cancelReason: reason,
        allocatedQty: 0,
      });
      await this.deps.auditService.record(tx, actor(caller), {
        action: kind === 'REPLENISH' ? 'replenish.cancelled' : 'bin_transfer.cancelled',
        targetType: 'floor_task',
        targetId: t.id,
        after: { taskNo: t.taskNo },
        reason,
      });
    });
    return this.get(caller, kind, id);
  }

  private async must(caller: Caller, kind: MoveKind, id: string, key: string): Promise<TaskRow> {
    const t = await this.repo.task(id);
    if (t?.kind !== kind || !caller.access.can('inventory.view', t.warehouseId))
      throw new NotFoundError(NAME[kind]);
    caller.access.require(key, t.warehouseId);
    return t;
  }

  private async lockOpen(tx: Tx, id: string): Promise<TaskRow> {
    const t = await this.repo.lockTask(tx, id);
    if (t === null) throw new NotFoundError('Floor task');
    if (t.status === 'DONE' || t.status === 'CANCELLED')
      throw conflict('TASK_CLOSED', `${t.taskNo} is ${t.status}`);
    return t;
  }
}

const actor = (c: Caller | null) => ({
  userId: c?.userId ?? null,
  ip: c?.ip ?? null,
  requestId: c?.requestId ?? null,
});
