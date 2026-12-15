import { ValidationError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { istToday } from '../../middleware/range.js';
import {
  DEFAULT_STALE_MINUTES,
  DEFAULT_STRATEGY,
  STRATEGY_TYPES,
  type StrategyRule,
  stepOf,
  strategyIssues,
  strategyView,
} from './floor.rules.js';

/** Debounce of the replenishment scan per warehouse (one job per window, delayed by it). */
const REPLENISH_WINDOW_MS = 30_000;

/**
 * D-74 W8 floor: put-away strategy (setup + panel), my tasks / my stats (pick + floor tasks),
 * operator load, and the debounced replenishment scan the stock engine triggers when stock leaves
 * a bin.
 */
export class FloorService {
  private readonly noted = new Map<string, number>();

  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'floorRepository'
      | 'stockSettings'
      | 'runInTransaction'
      | 'auditService'
      | 'warehousesService'
      | 'stockService'
      | 'fulfilmentFloor'
      | 'fulfilmentPicking'
      | 'jobsRuntime'
      | 'logger'
      | 'floorMoves'
      | 'countsService'
    >,
  ) {}

  private get repo() {
    return this.deps.floorRepository;
  }

  async staleMinutes(warehouseId: string): Promise<number> {
    const v = (await this.deps.stockSettings.raw(['floor.staleMinutes'], warehouseId)).get(
      'floor.staleMinutes',
    );
    return typeof v === 'number' && v > 0 ? v : DEFAULT_STALE_MINUTES;
  }

  // ── strategy (02.98–02.102) ──

  async strategyRules(warehouseId: string): Promise<StrategyRule[]> {
    const row = await this.repo.strategy(warehouseId);
    return row === null ? [...DEFAULT_STRATEGY] : (row.rules as unknown as StrategyRule[]);
  }

  async strategy(caller: Caller, warehouseId: string, key = 'inventory.view') {
    await this.deps.warehousesService.requireVisible(caller, warehouseId, key);
    const row = await this.repo.strategy(warehouseId);
    return {
      warehouseId,
      version: row?.version ?? 0,
      auditNo: row?.auditNo ?? null,
      updatedBy: row?.updatedBy ?? null,
      updatedAt: row?.updatedAt.toISOString() ?? null,
      isDefault: row === null,
      rules: strategyView(
        row === null ? DEFAULT_STRATEGY : (row.rules as unknown as StrategyRule[]),
      ),
      catalogue: STRATEGY_TYPES,
      note: 'Compatibility (temperature, category, secure / food-grade / hazard zones, storage rules, capacity) is always checked first; the strategy only orders compatible bins.',
    };
  }

  async setStrategy(
    caller: Caller,
    warehouseId: string,
    input: { expectedVersion: number; rules: StrategyRule[] },
  ) {
    await this.deps.warehousesService.requireVisible(caller, warehouseId, 'warehouse.configure');
    const issues = strategyIssues(input.rules);
    if (issues.length > 0)
      throw new ValidationError(issues.map((message) => ({ path: 'body.rules', message })));
    await this.deps.runInTransaction(async (tx) => {
      const auditNo = await this.deps.stockService.nextDocNo(tx, 'RULE');
      const rules = input.rules.map((r) => ({
        type: r.type,
        priority: r.priority,
        enabled: r.enabled,
        ...(r.params === undefined ? {} : { params: r.params }),
      }));
      await this.repo.saveStrategy(
        tx,
        warehouseId,
        rules,
        input.expectedVersion,
        auditNo,
        caller.userId,
      );
      await this.deps.auditService.record(
        tx,
        { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
        {
          action: 'putaway.strategy_updated',
          targetType: 'putaway_strategy',
          targetId: warehouseId,
          after: { auditNo, rules },
        },
      );
    });
    return this.strategy(caller, warehouseId, 'warehouse.configure');
  }

  // ── operators / my tasks ──

  /** Open floor tasks per assignee (operator picker load). Counts join in W13. */
  async load(warehouseId: string) {
    const [m, counts] = await Promise.all([
      this.repo.load(warehouseId),
      this.deps.countsService.load(warehouseId),
    ]);
    const out = new Map([...m].map(([u, k]) => [u, { ...k, COUNT: counts.get(u) ?? 0 }]));
    for (const [u, n] of counts)
      if (!out.has(u)) out.set(u, { PUTAWAY: 0, REPLENISH: 0, BIN_TRANSFER: 0, COUNT: n });
    return out;
  }

  /** D-78 C05: putaway / replenish / transfer / count tasks finished since `since`, per user. */
  async doneSince(warehouseId: string, since: Date): Promise<Map<string, number>> {
    const [floor, counts] = await Promise.all([this.repo.doneSince(warehouseId, since), this.deps.countsService.doneSince(warehouseId, since)]);
    for (const [u, n] of counts) floor.set(u, (floor.get(u) ?? 0) + n);
    return floor;
  }

  openTasksInBins(binIds: readonly string[]) {
    return this.repo.openInBins(binIds);
  }

  async myTasks(caller: Caller, warehouseId?: string) {
    if (warehouseId !== undefined) caller.access.require('inventory.view', warehouseId);
    const since = istToday();
    const scope = warehouseId === undefined ? caller.access.scope('inventory.view') : [warehouseId];
    const [floor, pick, counts] = await Promise.all([
      this.repo.mine(caller.userId, scope, since, warehouseId),
      this.deps.fulfilmentFloor.myTasks(caller.userId, scope, since),
      this.deps.countsService.myTasks(caller.userId, scope, since, warehouseId),
    ]);
    // D-75 06.M01: open pick tasks show their first lines (bin, pallet, image) on the phone.
    const first = await this.deps.fulfilmentPicking.firstLines(
      pick
        .filter((t) => t.status === 'OPEN' || t.status === 'IN_PROGRESS')
        .map((t) => t.shipmentId),
    );
    const rows = [
      ...pick.map((t) => ({
        firstLines: first.get(t.shipmentId) ?? [],
        source: 'PICK' as const,
        id: t.id,
        taskNo: t.taskNo,
        warehouseId: t.warehouseId,
        status: t.status,
        priority: t.priority,
        label: t.status === 'OPEN' ? 'To pick' : t.status === 'IN_PROGRESS' ? 'Picking' : 'Done',
        dueAt: t.deadlineAt?.toISOString() ?? null,
        createdAt: t.createdAt.toISOString(),
        completedAt: t.completedAt?.toISOString() ?? null,
        deepLink: `/fulfilment/tasks/${t.id}`,
      })),
      ...floor.map((t) => ({
        source: t.kind,
        id: t.id,
        taskNo: t.taskNo,
        warehouseId: t.warehouseId,
        status: t.status,
        priority: t.priority,
        label: stepOf(t).label,
        dueAt: null,
        createdAt: t.createdAt.toISOString(),
        completedAt: t.completedAt?.toISOString() ?? null,
        deepLink:
          t.kind === 'PUTAWAY'
            ? `/putaway/tasks/${t.id}`
            : t.kind === 'REPLENISH'
              ? `/replenishment/tasks/${t.id}`
              : `/bin-transfers/${t.id}`,
      })),
      ...counts.map((c) => ({
        source: 'COUNT' as const,
        id: c.id,
        taskNo: c.countNo,
        warehouseId: c.warehouseId,
        status: c.status,
        priority: 'NORMAL',
        label: c.open
          ? c.status === 'RECOUNT'
            ? 'Recount'
            : c.status === 'SCHEDULED'
              ? 'To freeze'
              : 'To count'
          : 'Submitted',
        dueAt: c.dueAt?.toISOString() ?? null,
        createdAt: c.createdAt.toISOString(),
        completedAt: c.submittedAt?.toISOString() ?? null,
        deepLink: `/counts/${c.id}`,
        open: c.open,
      })),
    ];
    const done = (r: { status: string; open?: boolean }) =>
      r.open === undefined
        ? r.status === 'DONE' || r.status === 'COMPLETED' || r.status === 'CANCELLED'
        : !r.open;
    return {
      open: rows.filter((r) => !done(r)),
      doneToday: rows.filter((r) => done(r)),
      future: { quota: 'FUTURE (W9 productivity)' },
    };
  }

  async myStats(caller: Caller, warehouseId?: string) {
    const t = await this.myTasks(caller, warehouseId);
    const all = [...t.open, ...t.doneToday];
    const doneN = t.doneToday.filter((r) => r.status !== 'CANCELLED').length;
    const assigned = t.open.length + doneN;
    const byKind: Record<string, { assigned: number; done: number }> = {};
    for (const r of all) {
      if (r.status === 'CANCELLED') continue;
      const k = (byKind[r.source] ??= { assigned: 0, done: 0 });
      k.assigned += 1;
      if (t.doneToday.includes(r)) k.done += 1;
    }
    return {
      day: istToday().toISOString(),
      assigned,
      done: doneN,
      completionPct: assigned === 0 ? 0 : Math.round((doneN / assigned) * 1000) / 10,
      byKind,
      quota: null,
      accuracyPct: null,
      future: ['quota', 'accuracyPct', 'routeMap', 'device'],
    };
  }

  // ── replenishment trigger (debounced; no polling) ──

  /** Stock left a bin of this warehouse: schedule one replenishment scan per window. */
  noteDrained(warehouseId: string): void {
    const now = Date.now();
    if ((this.noted.get(warehouseId) ?? 0) > now - REPLENISH_WINDOW_MS) return;
    this.noted.set(warehouseId, now);
    const bucket = Math.floor(now / REPLENISH_WINDOW_MS);
    void this.deps.jobsRuntime
      .enqueue(
        'replenish-scan',
        { warehouseId },
        `rp-${warehouseId}-${bucket}`,
        REPLENISH_WINDOW_MS,
      )
      .catch((e: unknown) => {
        this.deps.logger.warn({ err: e, warehouseId }, 'replenish-scan enqueue failed');
      });
  }

  /** D-74 dashboards: open floor tasks per kind + done since `since`. */
  facts(scope: 'ALL' | readonly string[], warehouseId: string | undefined, since: Date) {
    return this.deps.floorRepository.facts(scope, warehouseId, since);
  }

  replenishScan(warehouseId: string) {
    return this.deps.floorMoves.autoReplenish(warehouseId);
  }
}
