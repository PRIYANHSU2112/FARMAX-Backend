import { ForbiddenError, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { decodeCursor, encodeCursor, offsetOf } from '../../middleware/paging.js';
import { istRange } from '../../middleware/range.js';
import type { AlertCandidate, AlertSource } from '../dashboard/index.js';
import type { AdjustmentPlan } from '../stock/index.js';
import type { CountCreate, CountRow, LineCreate, ScheduleRow } from './counts.repository.js';
import {
  CLOSED,
  COUNTABLE,
  COUNT_DEFAULTS,
  type CountSettings,
  type CountStatus,
  type CountType,
  type Frequency,
  type LineQty,
  MAX_BINS,
  SETTING_KEYS,
  cleanBins,
  conflict,
  finalQty,
  nextRun,
  systemQtyOf,
  unprocessable,
  varianceOf,
  variancePct,
} from './counts.rules.js';

export interface CountScope {
  binIds?: string[];
  rackId?: string;
  zoneId?: string;
  variantId?: string;
  abcClass?: string;
}
export interface CreateCountInput {
  warehouseId: string;
  countType: CountType;
  scope: CountScope;
  counterId?: string;
  /** D-78 C30: the count team; `counterId` (or the first id) leads. */
  counterIds?: string[];
  blind: boolean;
  dueAt?: string;
  remarks?: string;
}
export interface SubmitInput {
  lines: { lineId?: string; binCode?: string; code?: string; countedQty: number }[];
  unexpected?: { binId: string; code: string; qty: number }[];
  remarks?: string;
}
export interface ScheduleInput {
  warehouseId: string;
  name: string;
  abcClass?: string | null;
  zoneId?: string | null;
  frequency: Frequency;
  nextCountAt: string;
  blind: boolean;
  counterId?: string | null;
  active: boolean;
}

type Deps = Pick<
  Cradle,
  | 'countsRepository'
  | 'runInTransaction'
  | 'auditService'
  | 'logger'
  | 'jobsRuntime'
  | 'stockService'
  | 'stockBins'
  | 'stockSettings'
  | 'storageService'
  | 'warehousesService'
  | 'approvalsService'
  | 'authClient'
  | 'catalogClient'
  | 'labelsService'
  | 'floorService'
  | 'fulfilmentFloor'
>;

const OPEN_FOR_COUNTING: readonly CountStatus[] = ['FROZEN', 'IN_PROGRESS'];
const actor = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const iso = (d: Date | null) => d?.toISOString() ?? null;
/** D-78 C30: lead first, no repeats. */
const teamOf = (lead: string | undefined, rest: readonly string[] | undefined) => [...new Set([...(lead === undefined ? [] : [lead]), ...(rest ?? [])])];
const teamOfRow = (c: Pick<CountRow, 'counterId' | 'counterIds'>) => (c.counterIds.length > 0 ? c.counterIds : c.counterId === null ? [] : [c.counterId]);
const pct = (now: number, before: number) => (before === 0 ? null : Math.round(((now - before) / before) * 1000) / 10);

/**
 * D-74 W13 cycle count (03.12, 03.30–03.48). SCHEDULED → FROZEN (bins + positions locked, freeze
 * rows, snapshot lines) → IN_PROGRESS → VARIANCE ⇄ RECOUNT → PENDING_APPROVAL (a stock adjustment
 * built from the variance, matrix tier) → COMPLETED. CANCELLED before approval unfreezes.
 */
export class CountsService {
  constructor(private readonly deps: Deps) {}

  private get repo() {
    return this.deps.countsRepository;
  }

  // ── settings ──

  async settings(warehouseId?: string): Promise<CountSettings> {
    const m = await this.deps.stockSettings.raw(Object.values(SETTING_KEYS), warehouseId ?? 'GLOBAL');
    const hours = m.get(SETTING_KEYS.freezeMaxHours);
    const max = m.get(SETTING_KEYS.maxRecounts);
    return {
      freezeUntil: m.get(SETTING_KEYS.freezeUntil) === 'SUBMIT' ? 'SUBMIT' : 'APPROVAL',
      freezeMaxHours: typeof hours === 'number' ? hours : COUNT_DEFAULTS.freezeMaxHours,
      maxRecounts: typeof max === 'number' ? max : COUNT_DEFAULTS.maxRecounts,
    };
  }

  async setSettings(caller: Caller, input: Partial<CountSettings>) {
    const before = await this.settings();
    await this.deps.runInTransaction(async (tx) => {
      for (const [k, key] of Object.entries(SETTING_KEYS) as [keyof CountSettings, string][])
        if (input[k] !== undefined) await this.deps.stockSettings.setRaw(tx, key, input[k], caller.userId);
      await this.deps.auditService.record(tx, actor(caller), {
        action: 'count.settings_updated',
        targetType: 'count_task',
        targetId: 'settings',
        before,
        after: input,
      });
    });
    return this.settings();
  }

  // ── create / assign ──

  async create(caller: Caller, input: CreateCountInput, key: string) {
    const prior = await this.repo.byKey('createKey', key);
    if (prior !== null) return this.detail(caller, prior.id);
    await this.deps.warehousesService.requireVisible(caller, input.warehouseId, 'counts.manage');
    const team = teamOf(input.counterId, input.counterIds);
    await this.requireMembers(input.warehouseId, team);
    const scope = await this.resolveScope(input.warehouseId, input.countType, input.scope);
    const id = await this.deps.runInTransaction(async (tx) => {
      const c = await this.insert(
        tx,
        {
          warehouseId: input.warehouseId,
          countType: input.countType,
          scope: input.scope,
          scopeLabel: scope.label,
          binIds: scope.binIds,
          blind: input.blind,
          counterId: team[0] ?? null,
          counterIds: team,
          assignedAt: team.length === 0 ? null : new Date(),
          abcClass: scope.abcClass,
          dueAt: input.dueAt === undefined ? null : new Date(input.dueAt),
          remarks: input.remarks ?? null,
          createKey: key,
          createdBy: caller.userId,
        },
        caller.requestId,
      );
      await this.audit(tx, caller, 'count.created', c.id, { countNo: c.countNo, scope: scope.label, bins: scope.binIds.length });
      return c.id;
    });
    return this.detail(caller, id);
  }

  /**
   * D-75 short pick: a BIN count of one bin, requested by the system in the caller's tx (no
   * permission of its own; the supervisor's action is audited by the caller). A live count that
   * already covers the bin is reused. Any difference goes through the usual adjustment approval.
   */
  async requestBinCount(
    tx: Tx,
    r: { warehouseId: string; binId: string; binCode: string; remarks: string; createdBy: string; requestId: string | null },
  ): Promise<string> {
    const open = await this.repo.openForBin(tx, r.warehouseId, r.binId);
    if (open !== null) return open;
    const c = await this.insert(
      tx,
      {
        warehouseId: r.warehouseId,
        countType: 'BIN',
        scope: { binIds: [r.binId] },
        scopeLabel: `Bin ${r.binCode}`,
        binIds: [r.binId],
        blind: true,
        counterId: null,
        assignedAt: null,
        abcClass: null,
        dueAt: null,
        remarks: r.remarks.slice(0, 500),
        createKey: null,
        createdBy: r.createdBy,
      },
      r.requestId,
    );
    return c.id;
  }

  async assign(caller: Caller, id: string, input: { counterId?: string; counterIds?: string[]; remarks?: string }) {
    const c = await this.must(caller, id, 'counts.manage');
    const team = teamOf(input.counterId, input.counterIds);
    const lead = team[0];
    if (lead === undefined) throw unprocessable('NO_COUNTER', 'Give at least one counter');
    await this.requireMembers(c.warehouseId, team);
    await this.deps.runInTransaction(async (tx) => {
      const x = await this.lockOpen(tx, id);
      if (!['SCHEDULED', 'FROZEN', 'IN_PROGRESS'].includes(x.status))
        throw conflict('NOT_ASSIGNABLE', `${x.countNo} is ${x.status}; assign before it is submitted`);
      await this.repo.update(tx, x.id, { counterId: lead, counterIds: team, assignedAt: new Date(), ...(input.remarks === undefined ? {} : { remarks: input.remarks }) });
      const had = new Set(teamOfRow(x));
      for (const u of team)
        if (u !== caller.userId && !had.has(u))
          await this.notice(tx, x, u, x.countNo, `Cycle count ${x.countNo} assigned to you`, x.scopeLabel, caller.requestId);
      await this.audit(tx, caller, 'count.assigned', x.id, { counterId: lead, counterIds: team, from: teamOfRow(x) }, input.remarks ?? null);
    });
    return this.detail(caller, id);
  }

  // ── freeze ──

  async freezePreview(caller: Caller, q: { warehouseId?: string; countId?: string; binIds?: string[] }) {
    let warehouseId = q.warehouseId;
    let binIds = q.binIds ?? [];
    if (q.countId !== undefined) {
      const c = await this.must(caller, q.countId, 'inventory.view');
      warehouseId = c.warehouseId;
      binIds = c.binIds;
    }
    if (warehouseId === undefined) throw unprocessable('WAREHOUSE_REQUIRED', 'Give countId, or warehouseId + binIds');
    caller.access.require('inventory.view', warehouseId);
    const [frozen, picks, floor] = await Promise.all([
      this.deps.stockBins.frozen(binIds),
      this.deps.fulfilmentFloor.binActivity(warehouseId, binIds),
      this.deps.floorService.openTasksInBins(binIds),
    ]);
    const blockers = frozen.size > 0 ? ['ALREADY_FROZEN'] : [];
    return {
      warehouseId,
      bins: binIds.length,
      activePicks: picks.activePicks,
      openAllocations: picks.openAllocations,
      openFloorTasks: floor,
      alreadyFrozen: [...frozen],
      blockers,
      note: 'Existing reservations stay; picks from a frozen bin wait (423 BIN_FROZEN) and FEFO allocation skips it.',
    };
  }

  /**
   * §11 freeze, one tx: lock the scope's bins FOR UPDATE, then their positions (id order — the
   * engine's order), insert one open freeze per bin, snapshot the shelf quantities into lines. A pick
   * racing the freeze either commits first (and is in the snapshot) or waits and gets 423.
   */
  async freeze(caller: Caller, id: string, remarks?: string) {
    await this.must(caller, id, 'counts.manage');
    await this.deps.runInTransaction(async (tx) => {
      const x = await this.lockOpen(tx, id);
      if (x.status !== 'SCHEDULED') throw conflict('NOT_SCHEDULED', `${x.countNo} is ${x.status}`);
      await this.deps.storageService.lockBins(tx, x.binIds, 'UPDATE');
      const positions = await this.deps.stockBins.freeze(tx, x.warehouseId, x.binIds, x.id, caller.userId);
      const lines: LineCreate[] = [];
      for (const p of [...positions].sort((a, b) => (a.binId ?? '').localeCompare(b.binId ?? '') || a.id.localeCompare(b.id)))
        for (const status of COUNTABLE) {
          const qty = systemQtyOf(p, status);
          if (qty > 0 && p.binId !== null)
            lines.push({
              countId: x.id,
              binId: p.binId,
              positionId: p.id,
              variantId: p.variantId,
              batchId: p.batchId,
              ownerType: p.ownerType,
              vendorId: p.vendorId,
              status,
              systemQty: qty,
              lineNo: lines.length + 1,
            });
        }
      await this.repo.createLines(tx, lines);
      await this.repo.update(tx, x.id, { status: 'FROZEN', frozenAt: new Date(), frozenBy: caller.userId, ...(remarks === undefined ? {} : { remarks }) });
      await emitWarehouseEvent(
        tx,
        'warehouse.bins_frozen.v1',
        {
          warehouseId: x.warehouseId,
          countId: x.id,
          countNo: x.countNo,
          binCodes: [...(await this.deps.storageService.binLocations(x.binIds)).values()].map((b) => b.binCode),
          frozenBy: caller.userId,
          frozenAt: new Date().toISOString(),
        },
        caller.requestId,
      );
      await this.audit(tx, caller, 'count.frozen', x.id, { countNo: x.countNo, bins: x.binIds.length, lines: lines.length }, remarks ?? null);
    });
    return this.detail(caller, id);
  }

  /** A counts manager may lift the freeze early (e.g. past count.freezeMaxHours); adjustments still apply deltas. */
  async unfreeze(caller: Caller, id: string, remarks: string) {
    await this.must(caller, id, 'counts.manage');
    await this.deps.runInTransaction(async (tx) => {
      const x = await this.lockOpen(tx, id);
      const n = await this.deps.stockBins.releaseFreezes(tx, x.id, null, 'MANUAL', caller.userId);
      if (n === 0) throw conflict('NOT_FROZEN', `${x.countNo} has no frozen bins`);
      await this.audit(tx, caller, 'count.unfrozen', x.id, { bins: n }, remarks);
    });
    return this.detail(caller, id);
  }

  // ── counting ──

  async lines(caller: Caller, id: string) {
    const c = await this.must(caller, id, 'inventory.view');
    const lines = await this.repo.lines(id);
    const hide = this.hideSystem(caller, c);
    const views = await this.lineViews(c, lines);
    return {
      count: { id: c.id, countNo: c.countNo, status: c.status, blind: c.blind, systemQtyHidden: hide },
      lines: views.map((v) => (hide ? { ...v, systemQty: null } : v)),
    };
  }

  /** Draft save (pause / resume): no variance until submit. */
  async progress(caller: Caller, id: string, lines: readonly { lineId: string; countedQty: number }[]) {
    await this.must(caller, id, 'counts.count');
    await this.deps.runInTransaction(async (tx) => {
      const x = await this.lockCounter(tx, caller, id);
      if (!OPEN_FOR_COUNTING.includes(x.status)) throw conflict('NOT_COUNTING', `${x.countNo} is ${x.status}`);
      this.checkLines(await this.repo.lines(id, tx), lines.map((l) => l.lineId));
      await this.repo.setCounted(tx, lines.map((l) => ({ id: l.lineId, countedQty: l.countedQty })), caller.userId);
      await this.repo.update(tx, x.id, { status: 'IN_PROGRESS', startedAt: x.startedAt ?? new Date() });
      await this.audit(tx, caller, 'count.progress_saved', x.id, { lines: lines.length });
    });
    return this.lines(caller, id);
  }

  async submit(caller: Caller, id: string, input: SubmitInput, key: string) {
    const prior = await this.repo.byKey('submitKey', key);
    if (prior !== null) return this.detail(caller, prior.id);
    const c = await this.must(caller, id, 'counts.count');
    const scopeBins = new Set(c.binIds);
    const binCodes = new Map((await this.deps.storageService.compatBins(c.warehouseId, c.binIds)).map((b) => [b.code.toUpperCase(), b.id]));
    // Resolve scanner-style lines (bin code + batch / QR) and unexpected finds before the tx.
    const byScan = await Promise.all(
      input.lines.map(async (l) => (l.lineId === undefined ? { ...l, ref: await this.cell(caller, binCodes, l.binCode ?? '', l.code ?? '') } : { ...l, ref: null })),
    );
    const finds = await Promise.all(
      (input.unexpected ?? []).map(async (u) => {
        if (!scopeBins.has(u.binId)) throw unprocessable('BIN_NOT_IN_SCOPE', 'That bin is not part of this count', { binId: u.binId });
        return { ...u, batch: await this.batchOf(caller, u.code) };
      }),
    );
    const s = await this.settings(c.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      const x = await this.lockCounter(tx, caller, id);
      if (!OPEN_FOR_COUNTING.includes(x.status)) throw conflict('NOT_COUNTING', `${x.countNo} is ${x.status}`);
      const existing = await this.repo.lines(id, tx);
      const counted = byScan.map((l) => {
        if (l.ref === null) return { id: l.lineId ?? '', countedQty: l.countedQty };
        const hits = existing.filter((e) => e.binId === l.ref.binId && e.batchId === l.ref.batchId);
        const hit = hits.length > 1 ? hits.find((e) => e.status === 'AVAILABLE') : hits[0];
        if (hit === undefined)
          throw unprocessable('LINE_NOT_FOUND', `${l.code ?? ''} in ${l.binCode ?? ''} is not a counted line; send it as unexpected`);
        return { id: hit.id, countedQty: l.countedQty };
      });
      this.checkLines(existing, counted.map((l) => l.id));
      await this.repo.setCounted(tx, counted, caller.userId);
      await this.repo.createLines(
        tx,
        finds.map((u, i) => ({
          countId: x.id,
          binId: u.binId,
          positionId: null,
          variantId: u.batch.variantId,
          batchId: u.batch.batchId,
          ownerType: 'FARMX',
          vendorId: null,
          status: 'AVAILABLE',
          systemQty: 0,
          countedQty: u.qty,
          countedBy: caller.userId,
          countedAt: new Date(),
          unexpected: true,
          lineNo: existing.length + i + 1,
        })),
      );
      const all = await this.repo.lines(id, tx);
      const missing = all.filter((l) => l.countedQty === null).map((l) => l.id);
      if (missing.length > 0) throw unprocessable('LINES_UNCOUNTED', `${missing.length} lines are not counted yet`, { lineIds: missing });
      const status = await this.settle(tx, caller, x, all, s);
      await this.repo.update(tx, x.id, { submittedAt: new Date(), submittedBy: caller.userId, submitKey: key, startedAt: x.startedAt ?? new Date(), status, ...(status === 'COMPLETED' ? { completedAt: new Date() } : {}) });
      await this.audit(tx, caller, 'count.submitted', x.id, { countNo: x.countNo, status, lines: all.length, unexpected: finds.length }, input.remarks ?? null);
    });
    return this.detail(caller, id);
  }

  async variance(caller: Caller, id: string) {
    const c = await this.must(caller, id, 'inventory.view');
    if (this.hideSystem(caller, c) && !['VARIANCE', 'PENDING_APPROVAL', 'COMPLETED'].includes(c.status))
      throw new ForbiddenError('A blind count shows the variance to the counts manager only');
    const [lines, s, tierOf] = await Promise.all([this.repo.lines(id), this.settings(c.warehouseId), this.deps.approvalsService.evaluator('STOCK_ADJUSTMENT')]);
    const views = await this.lineViews(c, lines);
    const price = new Map(
      (await this.deps.stockService.variantRows([...new Set(lines.map((l) => l.variantId))])).map((v) => [v.variantId, Number(v.sellingPrice ?? v.mrp ?? 0)]),
    );
    const rows = lines.map((l, i) => {
      const v = varianceOf(l);
      const value = Math.round(v * (price.get(l.variantId) ?? 0) * 100) / 100;
      const pct = variancePct(l);
      const tier = tierOf({ units: Math.abs(v), pct: pct === null ? null : Math.abs(pct), value: Math.abs(value) });
      return {
        ...views[i],
        counted: finalQty(l),
        variance: v,
        variancePct: pct,
        value,
        tier: v === 0 ? null : tier,
        needsRecount: v !== 0 && tier.tier >= 2 && c.recountCount < s.maxRecounts,
      };
    });
    const off = rows.filter((r) => r.variance !== 0);
    const units = off.reduce((a, r) => a + Math.abs(r.variance), 0);
    const system = off.reduce((a, r) => a + (r.systemQty ?? 0), 0);
    const value = Math.round(off.reduce((a, r) => a + Math.abs(r.value), 0) * 100) / 100;
    return {
      count: { id: c.id, countNo: c.countNo, status: c.status, recountCount: c.recountCount, recountsLeft: Math.max(0, s.maxRecounts - c.recountCount), adjustmentId: c.adjustmentId },
      lines: rows,
      totals: {
        lines: rows.length,
        varianceLines: off.length,
        units,
        net: off.reduce((a, r) => a + r.variance, 0),
        value,
        tier: off.length === 0 ? null : tierOf({ units, pct: system > 0 ? Math.round((units / system) * 10_000) / 100 : null, value }),
      },
    };
  }

  // ── recount ──

  async recount(caller: Caller, id: string, input: { lineIds?: string[]; counterId: string; remarks?: string }) {
    const c = await this.must(caller, id, 'counts.manage');
    if (input.counterId === c.counterId || input.counterId === c.submittedBy)
      throw conflict('SAME_COUNTER', 'A recount needs a different person than the first count');
    if (!(await this.isMember(c.warehouseId, input.counterId)))
      throw unprocessable('NOT_A_MEMBER', 'The recounter is not on this warehouse team');
    const s = await this.settings(c.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      const x = await this.lockOpen(tx, id);
      if (x.status !== 'VARIANCE') throw conflict('NOT_IN_VARIANCE', `${x.countNo} is ${x.status}`);
      if (x.recountCount >= s.maxRecounts) throw conflict('RECOUNT_LIMIT', `At most ${s.maxRecounts} recounts (count.maxRecounts)`);
      const lines = await this.repo.lines(id, tx);
      const ids = input.lineIds ?? lines.filter((l) => varianceOf(l) !== 0).map((l) => l.id);
      this.checkLines(lines, ids);
      if (ids.length === 0) throw unprocessable('NO_LINES', 'Nothing to recount');
      const rc = await this.repo.createRecount(tx, {
        recountNo: await this.deps.stockService.nextDocNo(tx, 'RC'),
        countId: x.id,
        lineIds: ids,
        counterId: input.counterId,
        remarks: input.remarks ?? null,
        requestedBy: caller.userId,
      });
      await this.repo.update(tx, x.id, { status: 'RECOUNT' });
      await this.notice(tx, x, input.counterId, rc.recountNo, `Recount ${rc.recountNo} of ${x.countNo} assigned to you`, `${ids.length} lines`, caller.requestId);
      await this.audit(tx, caller, 'count.recount_requested', x.id, { recountNo: rc.recountNo, lines: ids.length, counterId: input.counterId }, input.remarks ?? null);
    });
    return this.detail(caller, id);
  }

  async submitRecount(
    caller: Caller,
    id: string,
    recountId: string,
    input: { lines: { lineId: string; countedQty: number }[]; mediaIds?: string[]; remarks?: string },
  ) {
    const c = await this.must(caller, id, 'counts.count');
    const s = await this.settings(c.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      const x = await this.lockOpen(tx, id);
      if (x.pausedAt !== null) throw conflict('COUNT_PAUSED', `${x.countNo} is paused; resume it first`);
      const rc = await this.repo.recount(recountId, tx);
      if (rc?.countId !== x.id) throw new NotFoundError('Recount');
      if (rc.counterId !== caller.userId) throw new ForbiddenError('This recount is assigned to someone else');
      if (rc.status !== 'OPEN' || x.status !== 'RECOUNT') throw conflict('RECOUNT_CLOSED', `${rc.recountNo} is ${rc.status}`);
      const given = new Set(input.lines.map((l) => l.lineId));
      const missing = rc.lineIds.filter((l) => !given.has(l));
      if (missing.length > 0 || given.size !== rc.lineIds.length)
        throw unprocessable('RECOUNT_LINES', 'Send exactly the lines of this recount', { missing });
      await this.repo.setRecounted(tx, input.lines.map((l) => ({ id: l.lineId, recountQty: l.countedQty })), caller.userId);
      await this.repo.updateRecount(tx, rc.id, { status: 'SUBMITTED', submittedAt: new Date(), mediaIds: input.mediaIds ?? [], ...(input.remarks === undefined ? {} : { remarks: input.remarks }) });
      const all = await this.repo.lines(id, tx);
      const status = await this.settle(tx, caller, x, all, s);
      await this.repo.update(tx, x.id, { status, recountCount: x.recountCount + 1, ...(status === 'COMPLETED' ? { completedAt: new Date() } : {}) });
      await this.audit(tx, caller, 'count.recount_submitted', x.id, { recountNo: rc.recountNo, status }, input.remarks ?? null);
    });
    return this.detail(caller, id);
  }

  async cancel(caller: Caller, id: string, reason: string) {
    await this.must(caller, id, 'counts.manage');
    await this.deps.runInTransaction(async (tx) => {
      const x = await this.lockOpen(tx, id);
      if (x.status === 'PENDING_APPROVAL') throw conflict('ADJUSTMENT_PENDING', 'Reject the pending adjustment first');
      await this.deps.stockBins.releaseFreezes(tx, x.id, null, 'CANCELLED', caller.userId);
      await this.repo.cancelOpenRecounts(tx, x.id);
      await this.repo.update(tx, x.id, { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: caller.userId, cancelReason: reason });
      await this.audit(tx, caller, 'count.cancelled', x.id, { countNo: x.countNo }, reason);
    });
    return this.detail(caller, id);
  }

  // ── stock adjustment hooks (stock feature, same tx as the adjustment) ──

  /** The adjustment a count in VARIANCE asks for: delta = counted − snapshot per variance line. */
  async adjustmentPlan(caller: Caller, countId: string, lineIds: readonly string[] | null): Promise<AdjustmentPlan> {
    const c = await this.must(caller, countId, 'inventory.view');
    if (c.status !== 'VARIANCE') throw conflict('COUNT_NOT_IN_VARIANCE', `${c.countNo} is ${c.status}`);
    const lines = await this.repo.lines(countId);
    if (lineIds !== null) this.checkLines(lines, lineIds);
    const pick = (lineIds === null ? lines : lines.filter((l) => lineIds.includes(l.id))).filter((l) => varianceOf(l) !== 0);
    if (pick.length === 0) throw unprocessable('NO_VARIANCE', 'These lines have no variance');
    const units = pick.reduce((a, l) => a + Math.abs(varianceOf(l)), 0);
    const system = pick.reduce((a, l) => a + l.systemQty, 0);
    return {
      warehouseId: c.warehouseId,
      units,
      pct: system > 0 ? Math.round((units / system) * 10_000) / 100 : null,
      countLineIds: pick.map((l) => l.id),
      lines: pick.map((l) => ({
        positionId: l.positionId,
        status: l.status,
        delta: varianceOf(l),
        variantId: l.variantId,
        batchId: l.batchId,
        binId: l.binId,
        ownerType: l.ownerType,
        vendorId: l.vendorId,
      })),
    };
  }

  async attachAdjustment(tx: Tx, caller: Caller, countId: string, adjustmentId: string) {
    const x = await this.repo.lock(tx, countId);
    if (x === null) throw new NotFoundError('Count');
    if (x.status !== 'VARIANCE') throw conflict('COUNT_NOT_IN_VARIANCE', `${x.countNo} is ${x.status}`);
    await this.repo.update(tx, x.id, { status: 'PENDING_APPROVAL', adjustmentId });
    await this.audit(tx, caller, 'count.adjustment_requested', x.id, { adjustmentId });
  }

  /** Approve → COMPLETED + bins unfrozen; reject → back to VARIANCE (recount or a new adjustment). */
  async adjustmentDecided(tx: Tx, caller: Caller, countId: string, approved: boolean) {
    const x = await this.repo.lock(tx, countId);
    if (x?.status !== 'PENDING_APPROVAL') return;
    if (approved) {
      await this.deps.stockBins.releaseFreezes(tx, x.id, null, 'APPROVED', caller.userId);
      await this.repo.update(tx, x.id, { status: 'COMPLETED', completedAt: new Date() });
    } else await this.repo.update(tx, x.id, { status: 'VARIANCE', adjustmentId: null });
    await this.audit(tx, caller, approved ? 'count.completed' : 'count.adjustment_rejected', x.id, { adjustmentId: x.adjustmentId });
  }

  // ── pause / resume (D-78 D6) ──

  /**
   * Pauses the count session: bins stay frozen, progress / submit answer 409 COUNT_PAUSED until
   * it is resumed. A counter of the count or a holder of `counts.manage` may pause and resume.
   */
  async pause(caller: Caller, id: string, reason: string) {
    return this.setPaused(caller, id, reason);
  }

  async resume(caller: Caller, id: string) {
    return this.setPaused(caller, id, null);
  }

  private async setPaused(caller: Caller, id: string, reason: string | null) {
    const c = await this.must(caller, id, 'counts.count');
    if (!teamOfRow(c).includes(caller.userId)) caller.access.require('counts.manage', c.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      const x = await this.lockOpen(tx, id);
      if (reason === null) {
        if (x.pausedAt === null) return; // already running: a repeat is a no-op
        await this.repo.update(tx, x.id, { pausedAt: null, pausedBy: null, pauseReason: null });
        await this.audit(tx, caller, 'count.resumed', x.id, { pausedAt: iso(x.pausedAt) });
        return;
      }
      if (x.pausedAt !== null) return;
      if (!['FROZEN', 'IN_PROGRESS', 'RECOUNT'].includes(x.status)) throw conflict('NOT_COUNTING', `${x.countNo} is ${x.status}; only a running count can be paused`);
      await this.repo.update(tx, x.id, { pausedAt: new Date(), pausedBy: caller.userId, pauseReason: reason });
      await this.audit(tx, caller, 'count.paused', x.id, { status: x.status }, reason);
    });
    return this.detail(caller, id);
  }

  // ── reads ──

  async list(
    caller: Caller,
    f: {
      warehouseId?: string;
      status?: string;
      abcClass?: string;
      q?: string;
      from?: string;
      to?: string;
      zoneId?: string;
      categoryId?: string;
      cursor?: string;
      page?: number;
      limit: number;
    },
  ) {
    if (f.warehouseId !== undefined) caller.access.require('inventory.view', f.warehouseId);
    const statuses = (f.status?.split(',') as CountStatus[] | undefined) ?? (['SCHEDULED', 'FROZEN', 'IN_PROGRESS', 'VARIANCE', 'RECOUNT', 'PENDING_APPROVAL'] as CountStatus[]);
    const range = istRange(f.from, f.to, statuses.some((s) => CLOSED.includes(s)));
    const after = decodeCursor(f.cursor) as [string, string] | null;
    const offset = offsetOf(f);
    const ids = f.categoryId === undefined ? undefined : await this.repo.idsOfVariants(await this.deps.stockService.variantIdsInCategory(f.categoryId));
    const filter = {
      warehouseIds: caller.access.scope('inventory.view'),
      statuses,
      limit: f.limit,
      offset,
      ...(f.zoneId === undefined ? {} : { zoneId: f.zoneId }),
      ...(ids === undefined ? {} : { ids }),
      ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
      ...(f.abcClass === undefined ? {} : { abcClass: f.abcClass }),
      ...(f.q === undefined ? {} : { q: f.q }),
      ...(range.from === undefined ? {} : { from: range.from, to: range.to }),
      ...(after === null ? {} : { after }),
    };
    const [rows, total] = await Promise.all([this.repo.list(filter), offset === null ? undefined : this.repo.countList(filter)]);
    const page = rows.slice(0, f.limit);
    const last = page.at(-1);
    return {
      items: await this.views(page),
      nextCursor: rows.length > f.limit && last !== undefined ? encodeCursor([last.createdAt.toISOString(), last.id]) : null,
      limit: f.limit,
      ...(f.page === undefined ? {} : { page: f.page }),
      ...(total === undefined ? {} : { total: Math.min(total, 10_000), totalIsEstimate: total > 10_000 }),
    };
  }

  /** D-78 C02: last count time per stock position. */
  lastCounted(variantIds: readonly string[], positionIds: readonly string[]) {
    return this.repo.lastCounted(variantIds, positionIds);
  }

  /** D-78 N13: variants that already have an open SKU count (caller scope checked by the stock feature). */
  openSkuCounts(variantIds: readonly string[], warehouseIds: 'ALL' | readonly string[], warehouseId?: string) {
    return this.repo.openSkuCounts(variantIds, warehouseIds, warehouseId);
  }

  /** D-78 N14: count history of one SKU (submitted counts, newest first). */
  async productHistory(caller: Caller, variantId: string, q: { warehouseId?: string; limit: number }) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const rows = await this.repo.history(variantId, caller.access.scope('inventory.view'), q.warehouseId, q.limit);
    const names = await this.deps.authClient
      .contacts([...new Set(rows.flatMap((r) => (r.countedBy === null ? [] : [r.countedBy])))])
      .catch(() => new Map<string, { fullName: string }>());
    return rows.map((r) => ({
      countId: r.countId,
      countNo: r.countNo,
      countType: r.countType,
      warehouseId: r.warehouseId,
      countedAt: r.countedAt.toISOString(),
      systemQty: r.systemQty,
      countedQty: r.countedQty,
      variance: r.countedQty - r.systemQty,
      countedBy: r.countedBy === null ? null : { id: r.countedBy, name: names.get(r.countedBy)?.fullName ?? null },
    }));
  }

  async kpis(caller: Caller, warehouseId?: string) {
    if (warehouseId !== undefined) caller.access.require('inventory.view', warehouseId);
    const scope = caller.access.scope('inventory.view');
    const now = new Date();
    // Week = Monday–Sunday IST; `dueThisWeek` is what is still due before Sunday midnight IST.
    const ist = new Date(now.getTime() + 19_800_000);
    const weekEnd = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + ((8 - ist.getUTCDay()) % 7 || 7)) - 19_800_000);
    const [m, p] = await Promise.all([this.repo.statusCounts(scope, warehouseId), this.repo.planner(scope, warehouseId, weekEnd, now)]);
    const n = (s: CountStatus) => m.get(s) ?? 0;
    return {
      scheduled: n('SCHEDULED'),
      inProgress: n('FROZEN') + n('IN_PROGRESS') + n('RECOUNT'),
      variance: n('VARIANCE'),
      pendingApproval: n('PENDING_APPROVAL'),
      paused: p.paused,
      dueThisWeek: p.dueThisWeek,
      overdue: p.overdue,
      totalUnits: p.totalUnits,
      abcFocusPct: p.open === 0 ? null : Math.round((p.classA / p.open) * 1000) / 10,
      completed7d: p.done,
      delta: { previous: p.donePrev, changePct: pct(p.done, p.donePrev), basis: 'PREVIOUS_PERIOD' },
    };
  }

  async detail(caller: Caller, id: string) {
    const c = await this.must(caller, id, 'inventory.view');
    const [[view], frozen, recounts] = await Promise.all([this.views([c]), this.deps.stockBins.frozenOf(c.id), this.repo.recountsOf(c.id)]);
    return {
      ...view,
      scope: c.scope,
      binIds: c.binIds,
      frozenBins: frozen.length,
      remarks: c.remarks,
      pauseReason: c.pauseReason,
      pausedBy: c.pausedBy,
      frozenAt: iso(c.frozenAt),
      startedAt: iso(c.startedAt),
      submittedAt: iso(c.submittedAt),
      completedAt: iso(c.completedAt),
      cancelledAt: iso(c.cancelledAt),
      cancelReason: c.cancelReason,
      recountCount: c.recountCount,
      adjustmentId: c.adjustmentId,
      recounts: recounts.map((r) => ({ id: r.id, recountNo: r.recountNo, counterId: r.counterId, status: r.status, lines: r.lineIds.length, submittedAt: iso(r.submittedAt) })),
    };
  }

  // ── my tasks / operator load (floor + fulfilment) ──

  async myTasks(userId: string, warehouseIds: 'ALL' | readonly string[], since: Date, warehouseId?: string) {
    const [mine, recounts] = await Promise.all([this.repo.mine(userId, warehouseIds, since, warehouseId), this.repo.myRecounts(userId)]);
    const rc = new Set(recounts.map((c) => c.id));
    const rows = [...recounts, ...mine.filter((c) => !rc.has(c.id))].filter((c) => warehouseId === undefined || c.warehouseId === warehouseId);
    // Open for this user: their count still to submit, or a recount of theirs.
    return rows.map((c) => ({ ...c, open: rc.has(c.id) || ['SCHEDULED', 'FROZEN', 'IN_PROGRESS'].includes(c.status) }));
  }

  doneSince(warehouseId: string, since: Date) {
    return this.repo.doneSince(warehouseId, since);
  }

  load(warehouseId: string) {
    return this.repo.load(warehouseId);
  }

  /** D-74 01.09 alert source: counts past due, bins frozen longer than `count.freezeMaxHours` (COUNT_DUE). */
  alertSources(): AlertSource[] {
    return [
      {
        types: ['COUNT_DUE'],
        candidates: async () => {
          const s = await this.settings();
          const limit = new Date(Date.now() - s.freezeMaxHours * 3_600_000);
          const frozenBins = await this.deps.stockBins.openFreezeCounts();
          const out: AlertCandidate[] = [];
          for (const c of await this.repo.dueOrFrozen(limit, 2_000)) {
            const subject = { kind: 'COUNT', id: c.id, label: `${c.countNo} · ${c.scopeLabel}` };
            const action = { label: 'Open count', kind: 'COUNT', refId: c.id };
            if (c.frozenAt !== null && c.frozenAt < limit && (frozenBins.get(c.id) ?? 0) > 0)
              out.push({ warehouseId: c.warehouseId, type: 'COUNT_DUE', severity: 'HIGH', dedupeKey: `COUNT_FROZEN:${c.id}`, subject, action, detail: `Bins frozen for more than ${String(s.freezeMaxHours)} h` });
            if (c.dueAt !== null && c.dueAt.getTime() < Date.now() && ['SCHEDULED', 'FROZEN', 'IN_PROGRESS', 'RECOUNT'].includes(c.status))
              out.push({ warehouseId: c.warehouseId, type: 'COUNT_DUE', severity: 'MEDIUM', dedupeKey: `COUNT_DUE:${c.id}`, subject, action, detail: `Due ${c.dueAt.toISOString()}` });
          }
          return out;
        },
      },
    ];
  }

  // ── schedules (03.32 / 03.33) ──

  async schedules(caller: Caller, q: { warehouseId?: string; month?: string }) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const rows = await this.repo.schedules(caller.access.scope('inventory.view'), q.warehouseId);
    const [y, m] = (q.month ?? new Date().toISOString().slice(0, 7)).split('-').map(Number);
    const start = new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, 1));
    const end = new Date(Date.UTC(y ?? 2026, m ?? 1, 1));
    return rows.map((s) => {
      const runs: string[] = [];
      for (let d = s.nextCountAt; d < end && runs.length < 31; d = nextRun(d, s.frequency)) if (d >= start && s.active) runs.push(d.toISOString());
      return { ...this.scheduleView(s), runsInMonth: runs };
    });
  }

  async createSchedule(caller: Caller, input: ScheduleInput) {
    await this.deps.warehousesService.requireVisible(caller, input.warehouseId, 'counts.manage');
    this.checkSchedule(input);
    const s = await this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.createSchedule(tx, {
        warehouseId: input.warehouseId,
        name: input.name,
        abcClass: input.abcClass ?? null,
        zoneId: input.zoneId ?? null,
        frequency: input.frequency,
        nextCountAt: new Date(input.nextCountAt),
        blind: input.blind,
        counterId: input.counterId ?? null,
        active: input.active,
        createdBy: caller.userId,
      });
      await this.audit(tx, caller, 'count.schedule_created', row.id, { name: row.name, frequency: row.frequency }, null, 'count_schedule');
      return row;
    });
    await this.arm(s);
    return this.scheduleView(s);
  }

  async updateSchedule(caller: Caller, id: string, input: Partial<ScheduleInput> & { expectedVersion: number }) {
    const s0 = await this.repo.schedule(id);
    if (s0 === null || !caller.access.can('inventory.view', s0.warehouseId)) throw new NotFoundError('Schedule');
    caller.access.require('counts.manage', s0.warehouseId);
    this.checkSchedule({ ...s0, ...input, nextCountAt: input.nextCountAt ?? s0.nextCountAt.toISOString() } as ScheduleInput);
    await this.deps.runInTransaction(async (tx) => {
      await this.repo.updateSchedule(
        tx,
        id,
        {
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.abcClass === undefined ? {} : { abcClass: input.abcClass }),
          ...(input.zoneId === undefined ? {} : { zoneId: input.zoneId }),
          ...(input.frequency === undefined ? {} : { frequency: input.frequency }),
          ...(input.nextCountAt === undefined ? {} : { nextCountAt: new Date(input.nextCountAt) }),
          ...(input.blind === undefined ? {} : { blind: input.blind }),
          ...(input.counterId === undefined ? {} : { counterId: input.counterId }),
          ...(input.active === undefined ? {} : { active: input.active }),
          updatedBy: caller.userId,
        },
        input.expectedVersion,
      );
      await this.audit(tx, caller, 'count.schedule_updated', id, input, null, 'count_schedule');
    });
    const s = await this.repo.schedule(id);
    if (s === null) throw new NotFoundError('Schedule');
    await this.arm(s);
    return this.scheduleView(s);
  }

  /**
   * BullMQ `count-schedule` job (delayed to nextCountAt, one jobId per run): creates the count and
   * re-arms itself. A run whose scope is empty (no ABC classes yet) only advances.
   */
  async runSchedule(scheduleId: string): Promise<void> {
    const next = await this.deps.runInTransaction(async (tx) => {
      const s = await this.repo.lockSchedule(tx, scheduleId);
      if (s?.active !== true) return null;
      if (s.nextCountAt.getTime() > Date.now() + 60_000) return s;
      let countId: string | null = null;
      try {
        const type: CountType = s.abcClass === null ? 'ZONE' : 'ABC';
        const scope: CountScope = { ...(s.abcClass === null ? {} : { abcClass: s.abcClass }), ...(s.zoneId === null ? {} : { zoneId: s.zoneId }) };
        const r = await this.resolveScope(s.warehouseId, type, scope);
        const c = await this.insert(
          tx,
          {
            warehouseId: s.warehouseId,
            countType: type,
            scope,
            scopeLabel: `${s.name} · ${r.label}`,
            binIds: r.binIds,
            blind: s.blind,
            counterId: s.counterId,
            assignedAt: s.counterId === null ? null : new Date(),
            abcClass: r.abcClass,
            dueAt: nextRun(s.nextCountAt, 'DAILY'),
            remarks: null,
            scheduleId: s.id,
            createdBy: s.createdBy,
          },
          null,
        );
        countId = c.id;
      } catch (e) {
        this.deps.logger.warn({ err: e, scheduleId }, 'count schedule: no count created');
      }
      let at = nextRun(s.nextCountAt, s.frequency);
      while (at.getTime() <= Date.now()) at = nextRun(at, s.frequency);
      await this.repo.updateSchedule(tx, s.id, { nextCountAt: at, ...(countId === null ? {} : { lastCountId: countId }) });
      await this.deps.auditService.record(tx, { userId: s.createdBy, ip: null, requestId: null }, {
        action: 'count.schedule_ran',
        targetType: 'count_schedule',
        targetId: s.id,
        after: { countId, nextCountAt: at.toISOString() },
      });
      return { ...s, nextCountAt: at };
    });
    if (next !== null) await this.arm(next);
  }

  // ── helpers ──

  private async insert(
    tx: Tx,
    p: Omit<CountCreate, 'countNo' | 'scope'> & { scope: CountScope },
    requestId: string | null,
  ): Promise<CountRow> {
    const c = await this.repo.create(tx, { ...p, countNo: await this.deps.stockService.nextDocNo(tx, 'CC') });
    if (c.counterId !== null && c.counterId !== c.createdBy)
      await this.notice(tx, c, c.counterId, c.countNo, `Cycle count ${c.countNo} assigned to you`, c.scopeLabel, requestId);
    return c;
  }

  private async resolveScope(warehouseId: string, type: CountType, s: CountScope): Promise<{ binIds: string[]; label: string; abcClass: string | null }> {
    const all = await this.deps.storageService.compatBins(warehouseId, type === 'BIN' ? (s.binIds ?? []) : null);
    let bins = all;
    let label: string;
    if (type === 'BIN') {
      const missing = (s.binIds ?? []).filter((b) => !all.some((x) => x.id === b));
      if (missing.length > 0) throw unprocessable('BIN_NOT_FOUND', 'Some bins are not in this warehouse', { binIds: missing });
      label = all.length === 1 ? `Bin ${all[0]?.code ?? ''}` : `${all.length} bins`;
    } else if (type === 'RACK') {
      bins = all.filter((b) => b.rackId === s.rackId);
      label = `Rack ${bins[0]?.rack.code ?? ''}`;
    } else if (type === 'ZONE' && s.abcClass === undefined) {
      bins = all.filter((b) => b.zoneId === s.zoneId);
      label = `Zone ${bins[0]?.rack.zone.name ?? ''}`;
    } else {
      const variants = type === 'SKU' ? [s.variantId ?? ''] : await this.deps.stockBins.variantsOfAbc(warehouseId, s.abcClass ?? '');
      const held = new Set(await this.deps.stockBins.binsHolding(warehouseId, variants));
      bins = all.filter((b) => held.has(b.id) && (s.zoneId === undefined || b.zoneId === s.zoneId));
      if (type === 'SKU') {
        const [v] = await this.deps.stockService.variantRows([s.variantId ?? '']);
        label = `SKU ${v?.sku ?? ''}`;
      } else label = `Class ${s.abcClass ?? ''}${s.zoneId === undefined ? '' : ` · zone ${bins[0]?.rack.zone.name ?? ''}`}`;
    }
    if (bins.length === 0) throw unprocessable('EMPTY_SCOPE', 'No bins in this scope');
    if (bins.length > MAX_BINS) throw unprocessable('SCOPE_TOO_LARGE', `At most ${MAX_BINS} bins per count; narrow the scope`, { bins: bins.length });
    return { binIds: bins.map((b) => b.id), label, abcClass: type === 'ABC' ? (s.abcClass ?? null) : null };
  }

  /**
   * After a submit / recount: bins with no variance unfreeze now; with count.freezeUntil=SUBMIT
   * every bin does (adjustments apply deltas). No variance at all → COMPLETED.
   */
  private async settle(tx: Tx, caller: Caller, x: CountRow, lines: readonly (LineQty & { binId: string })[], s: CountSettings): Promise<CountStatus> {
    const anyVariance = lines.some((l) => varianceOf(l) !== 0);
    if (!anyVariance || s.freezeUntil === 'SUBMIT') {
      await this.deps.stockBins.releaseFreezes(tx, x.id, null, anyVariance ? 'SUBMIT' : 'SUBMIT_NO_VARIANCE', caller.userId);
    } else {
      const clean = cleanBins(lines, x.binIds);
      if (clean.length > 0) await this.deps.stockBins.releaseFreezes(tx, x.id, clean, 'SUBMIT_NO_VARIANCE', caller.userId);
    }
    return anyVariance ? 'VARIANCE' : 'COMPLETED';
  }

  /** A scanner line: bin code + batch no / unit QR / label → (bin, batch). */
  private async cell(caller: Caller, binCodes: Map<string, string>, binCode: string, code: string) {
    const binId = binCodes.get(binCode.trim().toUpperCase());
    if (binId === undefined) throw unprocessable('BIN_NOT_IN_SCOPE', `${binCode} is not part of this count`);
    return { binId, batchId: (await this.batchOf(caller, code)).batchId };
  }

  /** Batch of a scanned code: unit / carton QR, GS1, or a plain batch number of exactly one SKU. */
  private async batchOf(caller: Caller, code: string): Promise<{ variantId: string; batchId: string }> {
    const raw = code.trim().toUpperCase();
    const hit = await this.deps.labelsService.resolve(caller, raw).catch(() => null);
    if (hit?.batchId != null) return { variantId: hit.variantId, batchId: hit.batchId };
    const batchNo = hit !== null && 'batchNo' in hit && hit.batchNo != null ? hit.batchNo.toUpperCase() : raw;
    const ids = await this.deps.stockService.batchIdsByNo(batchNo);
    const rows = (await this.deps.stockService.batchRows(ids)).filter((b) => hit === null || b.variantId === hit.variantId);
    const [b] = rows;
    if (b === undefined || rows.length > 1) throw unprocessable('UNKNOWN_CODE', `${code} does not name one batch; scan the unit QR or batch label`);
    return { variantId: b.variantId, batchId: b.id };
  }

  private checkLines(lines: readonly { id: string }[], ids: readonly string[]) {
    const known = new Set(lines.map((l) => l.id));
    const bad = ids.filter((i) => !known.has(i));
    if (bad.length > 0) throw unprocessable('LINE_NOT_IN_COUNT', 'Some lines are not part of this count', { lineIds: bad });
  }

  private checkSchedule(s: Pick<ScheduleInput, 'abcClass' | 'zoneId'>) {
    if ((s.abcClass ?? null) === null && (s.zoneId ?? null) === null)
      throw unprocessable('SCOPE_REQUIRED', 'Give an ABC class, a zone, or both');
  }

  private async arm(s: ScheduleRow): Promise<void> {
    if (!s.active) return;
    const delay = Math.max(0, s.nextCountAt.getTime() - Date.now());
    await this.deps.jobsRuntime
      .enqueue('count-schedule', { scheduleId: s.id }, `cs-${s.id}-${String(s.nextCountAt.getTime())}`, delay)
      .catch((e: unknown) => {
        this.deps.logger.warn({ err: e, scheduleId: s.id }, 'count schedule: enqueue failed');
      });
  }

  private hideSystem(caller: Caller, c: CountRow): boolean {
    return c.blind && (teamOfRow(c).includes(caller.userId) || !caller.access.can('counts.manage', c.warehouseId));
  }

  private async must(caller: Caller, id: string, key: string): Promise<CountRow> {
    const c = await this.repo.get(id);
    if (c === null || !caller.access.can('inventory.view', c.warehouseId)) throw new NotFoundError('Count');
    caller.access.require(key, c.warehouseId);
    return c;
  }

  private async lockOpen(tx: Tx, id: string): Promise<CountRow> {
    const x = await this.repo.lock(tx, id);
    if (x === null) throw new NotFoundError('Count');
    if (CLOSED.includes(x.status)) throw conflict('COUNT_CLOSED', `${x.countNo} is ${x.status}`);
    return x;
  }

  /** The counter's own count; an unassigned count is taken by the first counter who saves. */
  private async lockCounter(tx: Tx, caller: Caller, id: string): Promise<CountRow> {
    const x = await this.lockOpen(tx, id);
    if (x.pausedAt !== null) throw conflict('COUNT_PAUSED', `${x.countNo} is paused; resume it first`);
    if (x.counterId === null) {
      await this.repo.update(tx, x.id, { counterId: caller.userId, counterIds: [caller.userId], assignedAt: new Date() });
      return { ...x, counterId: caller.userId, counterIds: [caller.userId], version: x.version + 1 };
    }
    if (!teamOfRow(x).includes(caller.userId)) throw new ForbiddenError('This count is assigned to someone else');
    return x;
  }

  private async isMember(warehouseId: string, userId: string): Promise<boolean> {
    return (await this.deps.authClient.scopeMembers(warehouseId)).some((m) => m.userId === userId);
  }

  private async requireMembers(warehouseId: string, team: readonly string[]) {
    if (team.length === 0) return;
    const members = new Set((await this.deps.authClient.scopeMembers(warehouseId)).map((m) => m.userId));
    const missing = team.filter((u) => !members.has(u));
    if (missing.length > 0) throw unprocessable('NOT_A_MEMBER', 'The counter is not on this warehouse team', { userIds: missing });
  }

  private notice(tx: Tx, c: { warehouseId: string; id: string }, userId: string, refNo: string, title: string, body: string, requestId: string | null) {
    return emitWarehouseEvent(
      tx,
      'warehouse.user_notice.v1',
      { userId, warehouseId: c.warehouseId, kind: 'COUNT_ASSIGNED', refNo, title, body, deepLink: `/counts/${c.id}` },
      requestId ?? c.id,
    );
  }

  private audit(
    tx: Tx,
    caller: Caller,
    action: string,
    targetId: string,
    after: object | null,
    reason: string | null = null,
    targetType: 'count_task' | 'count_schedule' = 'count_task',
  ) {
    return this.deps.auditService.record(tx, actor(caller), { action, targetType, targetId, after, reason });
  }

  private async views(rows: readonly CountRow[]) {
    const skuIds = [...new Set(rows.flatMap((r) => (r.countType === 'SKU' ? [(r.scope as CountScope).variantId ?? ''] : [])).filter((v) => v !== ''))];
    const [names, totals, variants, cats] = await Promise.all([
      this.deps.authClient.contacts([...new Set(rows.flatMap(teamOfRow))]).catch(() => new Map<string, { fullName: string }>()),
      this.repo.lineTotals(rows.map((r) => r.id)),
      skuIds.length === 0 ? [] : this.deps.stockService.variantRows(skuIds),
      skuIds.length === 0 ? null : this.deps.catalogClient.categories().catch(() => null),
    ]);
    const catOf = new Map(variants.map((v) => [v.variantId, v.rootCategoryId ?? v.categoryId]));
    const category = (r: CountRow) => {
      const cid = r.countType === 'SKU' ? catOf.get((r.scope as CountScope).variantId ?? '') : undefined;
      return cid === undefined ? null : { id: cid, name: cats?.get(cid) ?? null };
    };
    return rows.map((r) => ({
      // D-78 C29 / C30 / D6. itemsToCount is null until the freeze snapshots the lines.
      counters: teamOfRow(r).map((u) => ({ id: u, name: names.get(u)?.fullName ?? null })),
      paused: r.pausedAt !== null,
      pausedAt: iso(r.pausedAt),
      itemsToCount: totals.get(r.id)?.lines ?? null,
      systemUnits: r.blind ? null : (totals.get(r.id)?.units ?? null),
      category: category(r),
      id: r.id,
      countNo: r.countNo,
      warehouseId: r.warehouseId,
      countType: r.countType,
      scopeLabel: r.scopeLabel,
      binCount: r.binIds.length,
      blind: r.blind,
      abcClass: r.abcClass,
      status: r.status,
      counter: r.counterId === null ? null : { id: r.counterId, name: names.get(r.counterId)?.fullName ?? null },
      dueAt: iso(r.dueAt),
      scheduleId: r.scheduleId,
      createdAt: r.createdAt.toISOString(),
      version: r.version,
    }));
  }

  private async lineViews(c: CountRow, lines: readonly Awaited<ReturnType<CountsService['repo']['lines']>>[number][]) {
    const [bins, variants, batches] = await Promise.all([
      this.deps.storageService.compatBins(c.warehouseId, [...new Set(lines.map((l) => l.binId))]),
      this.deps.stockService.variantRows([...new Set(lines.map((l) => l.variantId))]),
      this.deps.stockService.batchRows([...new Set(lines.map((l) => l.batchId))]),
    ]);
    const bin = new Map(bins.map((b) => [b.id, b.code]));
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const bt = new Map(batches.map((x) => [x.id, x]));
    return lines.map((l) => ({
      id: l.id,
      lineNo: l.lineNo,
      bin: { id: l.binId, code: bin.get(l.binId) ?? null },
      product: { variantId: l.variantId, sku: v.get(l.variantId)?.sku ?? null, name: v.get(l.variantId)?.name ?? null },
      batch: { id: l.batchId, batchNo: bt.get(l.batchId)?.batchNo ?? null, expiry: bt.get(l.batchId)?.expiryDate?.toISOString().slice(0, 10) ?? null },
      status: l.status,
      unexpected: l.unexpected,
      systemQty: l.systemQty,
      countedQty: l.countedQty,
      recountQty: l.recountQty,
    }));
  }

  private scheduleView(s: ScheduleRow) {
    return {
      id: s.id,
      warehouseId: s.warehouseId,
      name: s.name,
      abcClass: s.abcClass,
      zoneId: s.zoneId,
      frequency: s.frequency,
      nextCountAt: s.nextCountAt.toISOString(),
      blind: s.blind,
      counterId: s.counterId,
      active: s.active,
      lastCountId: s.lastCountId,
      version: s.version,
    };
  }
}
