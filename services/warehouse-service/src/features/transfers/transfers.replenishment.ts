import { AppError, ConflictError, ErrorCode, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import { isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import type { Paging } from '../../middleware/paging.js';
import { decodeCursor, toPageResult } from '../../middleware/paging.js';
import type { LaneRow, SuggestionRow } from './transfers.repository.js';
import { istDay, suggestQty } from './transfers.rules.js';

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const PAGE = 500;

export interface LaneInput {
  sourceWarehouseId: string;
  destWarehouseId: string;
  variantId: string;
  sourceMinQty: number;
  destReorderPoint: number;
  destTargetQty?: number;
  ruleType: 'REORDER_POINT' | 'DEMAND';
  coverDays?: number;
  active?: boolean;
}

/**
 * D-77 W12.09 lane rules (GLOBAL `warehouse.configure`, the threshold key) and the W21.08
 * replenishment engine: a daily run (and an on-demand one) writes one suggestion per lane that
 * needs stock; approving one creates the transfer request already submitted, in one transaction
 * that also claims the suggestion (a double approve creates no second request).
 */
export class TransferReplenishment {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'transfersRepository'
      | 'restockService'
      | 'stockService'
      | 'warehousesService'
      | 'runInTransaction'
      | 'auditService'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.transfersRepository;
  }

  // ── lanes ──

  async lanes(
    caller: Caller,
    q: { sourceWarehouseId?: string; destWarehouseId?: string; variantId?: string; active?: boolean },
    p: Paging,
  ) {
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.lanes(caller.access.scope('inventory.view'), {
      ...q,
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const page = toPageResult(rows, { limit: p.limit }, (l) => [l.id]);
    return { ...page, items: await this.laneViews(page.items) };
  }

  async createLane(caller: Caller, input: LaneInput) {
    this.assertGlobal(caller);
    await this.assertLane(input);
    try {
      const id = await this.deps.runInTransaction(async (tx) => {
        const l = await this.repo.createLane(tx, {
          id: uuidv7(),
          sourceWarehouseId: input.sourceWarehouseId,
          destWarehouseId: input.destWarehouseId,
          variantId: input.variantId,
          sourceMinQty: input.sourceMinQty,
          destReorderPoint: input.destReorderPoint,
          destTargetQty: input.destTargetQty ?? input.destReorderPoint * 2,
          ruleType: input.ruleType,
          coverDays: input.coverDays ?? 14,
          active: input.active ?? true,
          updatedBy: caller.userId,
        });
        await this.deps.auditService.record(tx, actorOf(caller), {
          action: 'transfer_lane.created',
          targetType: 'transfer_lane',
          targetId: l.id,
          after: { ...input },
        });
        return l.id;
      });
      return await this.lane(id);
    } catch (e) {
      // The only conflict this transaction can hit is the (source, dest, variant) unique key.
      if (isUniqueViolation(e) || e instanceof ConflictError)
        throw new ConflictError('A rule for this lane and product exists', { details: { reason: 'LANE_EXISTS' } });
      throw e;
    }
  }

  async updateLane(caller: Caller, id: string, input: Partial<LaneInput> & { expectedVersion: number }) {
    this.assertGlobal(caller);
    const cur = await this.repo.lane(id);
    if (cur === null) throw new NotFoundError('Lane');
    const { expectedVersion, ...patch } = input;
    const next = { ...cur, ...patch };
    await this.assertLane({ ...next, ruleType: next.ruleType as LaneInput['ruleType'] });
    await this.deps.runInTransaction(async (tx) => {
      const n = await this.repo.updateLane(tx, id, expectedVersion, {
        sourceMinQty: next.sourceMinQty,
        destReorderPoint: next.destReorderPoint,
        destTargetQty: next.destTargetQty,
        ruleType: next.ruleType,
        coverDays: next.coverDays,
        active: next.active,
        updatedBy: caller.userId,
      });
      if (n === 0) throw this.stale();
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'transfer_lane.updated',
        targetType: 'transfer_lane',
        targetId: id,
        after: patch,
      });
    });
    return this.lane(id);
  }

  async deleteLane(caller: Caller, id: string, expectedVersion: number) {
    this.assertGlobal(caller);
    await this.deps.runInTransaction(async (tx) => {
      if ((await this.repo.deleteLane(tx, id, expectedVersion)) === 0) {
        if ((await this.repo.lane(id, tx)) === null) throw new NotFoundError('Lane');
        throw this.stale();
      }
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'transfer_lane.deleted',
        targetType: 'transfer_lane',
        targetId: id,
      });
    });
  }

  // ── engine ──

  /** Daily job / on-demand: one suggestion per lane needing stock today (a re-run adds none twice). */
  async run(now = new Date()) {
    const runDate = istDay(now);
    const since = new Date(now.getTime() - 30 * 86_400_000);
    let cursor: string | null = null;
    let lanes = 0;
    let suggested = 0;
    for (;;) {
      const page: LaneRow[] = await this.repo.activeLanes(cursor, PAGE);
      if (page.length === 0) break;
      lanes += page.length;
      cursor = page.at(-1)?.id ?? null;
      const dest = page.map((l) => ({ warehouseId: l.destWarehouseId, variantId: l.variantId }));
      const src = page.map((l) => ({ warehouseId: l.sourceWarehouseId, variantId: l.variantId }));
      const [avail, inbound, issued] = await Promise.all([
        this.repo.available([...dest, ...src]),
        this.repo.inbound(dest),
        this.repo.issued30(page.filter((l) => l.ruleType === 'DEMAND').map((l) => ({ warehouseId: l.destWarehouseId, variantId: l.variantId })), since),
      ]);
      const rows = page.flatMap((l) => {
        const dk = `${l.destWarehouseId}:${l.variantId}`;
        const f = {
          destAvailable: avail.get(dk) ?? 0,
          inbound: inbound.get(dk) ?? 0,
          sourceAvailable: avail.get(`${l.sourceWarehouseId}:${l.variantId}`) ?? 0,
          issued30: issued.get(dk) ?? 0,
        };
        const s = suggestQty({ ...l, ruleType: l.ruleType as 'REORDER_POINT' | 'DEMAND' }, f);
        return s.qty <= 0
          ? []
          : [
              {
                id: uuidv7(),
                laneId: l.id,
                runDate: new Date(`${runDate}T00:00:00Z`),
                sourceWarehouseId: l.sourceWarehouseId,
                destWarehouseId: l.destWarehouseId,
                variantId: l.variantId,
                destAvailable: f.destAvailable,
                inboundQty: f.inbound,
                sourceAvailable: f.sourceAvailable,
                targetQty: s.targetQty,
                suggestedQty: s.qty,
              },
            ];
      });
      suggested += await this.repo.insertSuggestions(rows);
      if (page.length < PAGE) break;
    }
    this.deps.logger.info({ runDate, lanes, suggested }, 'replenishment run');
    return { runDate, lanes, suggested };
  }

  /** On demand (GLOBAL): same as the daily job. */
  async runNow(caller: Caller) {
    this.assertGlobal(caller);
    const r = await this.run();
    await this.deps.runInTransaction((tx) =>
      this.deps.auditService.record(tx, actorOf(caller), {
        action: 'replenishment.run',
        targetType: 'replenishment',
        targetId: `run:${r.runDate}`,
        after: r,
      }),
    );
    return r;
  }

  async suggestions(caller: Caller, q: { status?: string; warehouseId?: string; runDate?: string }, p: Paging) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.suggestions(caller.access.scope('inventory.view'), {
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
      ...(q.runDate === undefined ? {} : { runDate: new Date(`${q.runDate}T00:00:00Z`) }),
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const page = toPageResult(rows, { limit: p.limit }, (s) => [s.id]);
    return { ...page, items: await this.suggestionViews(page.items) };
  }

  /** OPEN → APPROVED + a submitted transfer request (RST) for the suggested (or edited) qty. */
  async approve(caller: Caller, id: string, input: { qty?: number }) {
    const s = await this.mustOpen(id);
    const qty = input.qty ?? s.suggestedQty;
    const req = await this.deps.restockService.create(
      caller,
      {
        type: 'TRANSFER',
        destWarehouseId: s.destWarehouseId,
        sourceWarehouseId: s.sourceWarehouseId,
        requiredBy: istDay(new Date(Date.now() + 2 * 86_400_000)),
        notes: `Replenishment engine ${s.runDate.toISOString().slice(0, 10)}`,
        lines: [{ variantId: s.variantId, requestedQty: qty }],
      },
      {
        submit: true,
        inTx: async (tx, requestId) => {
          if (!(await this.repo.decideSuggestion(tx, id, { status: 'APPROVED', restockRequestId: requestId, decidedBy: caller.userId })))
            throw new ConflictError('The suggestion was decided meanwhile', { details: { reason: 'INVALID_STATE' } });
          await this.deps.auditService.record(tx, actorOf(caller), {
            action: 'replenishment.approved',
            targetType: 'replenishment',
            targetId: id,
            after: { restockRequestId: requestId, qty },
          });
        },
      },
    );
    return { suggestion: (await this.suggestionViews([await this.must(id)]))[0], restockRequest: req };
  }

  async flag(caller: Caller, id: string, reason: string) {
    return this.decide(caller, id, 'FLAGGED', reason);
  }

  async dismiss(caller: Caller, id: string, reason: string | null) {
    return this.decide(caller, id, 'DISMISSED', reason);
  }

  // ── helpers ──

  private async decide(caller: Caller, id: string, status: 'FLAGGED' | 'DISMISSED', reason: string | null) {
    const s = await this.mustOpen(id);
    caller.access.require('inventory.restock_request', s.destWarehouseId);
    await this.deps.runInTransaction(async (tx) => {
      if (!(await this.repo.decideSuggestion(tx, id, { status, flagReason: reason, decidedBy: caller.userId })))
        throw new ConflictError('The suggestion was decided meanwhile', { details: { reason: 'INVALID_STATE' } });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: status === 'FLAGGED' ? 'replenishment.flagged' : 'replenishment.dismissed',
        targetType: 'replenishment',
        targetId: id,
        reason,
      });
    });
    return (await this.suggestionViews([await this.must(id)]))[0];
  }

  private async must(id: string): Promise<SuggestionRow> {
    const s = await this.repo.suggestion(id);
    if (s === null) throw new NotFoundError('Suggestion');
    return s;
  }

  private async mustOpen(id: string): Promise<SuggestionRow> {
    const s = await this.must(id);
    if (s.status !== 'OPEN') throw new ConflictError(`The suggestion is ${s.status}`, { details: { reason: 'INVALID_STATE' } });
    return s;
  }

  private assertGlobal(caller: Caller) {
    if (!caller.access.isGlobal('warehouse.configure')) throw new ForbiddenError('Lane rules are set by a global admin');
  }

  private async assertLane(l: LaneInput) {
    const bad = (path: string, message: string) =>
      new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { issues: [{ path, message }] } });
    if (l.sourceWarehouseId === l.destWarehouseId) throw bad('body.destWarehouseId', 'must differ from the source');
    if ((l.destTargetQty ?? l.destReorderPoint * 2) < l.destReorderPoint)
      throw bad('body.destTargetQty', 'must be at least the reorder point');
    const whs = await this.deps.warehousesService.findMany([l.sourceWarehouseId, l.destWarehouseId]);
    if (whs.length !== 2) throw bad('body.sourceWarehouseId', 'unknown warehouse');
    if ((await this.deps.stockService.variantRows([l.variantId])).length === 0) throw bad('body.variantId', 'unknown product');
  }

  private stale() {
    return new ConflictError('The rule changed meanwhile; reload', { details: { reason: 'VERSION_CONFLICT' } });
  }

  private async lane(id: string) {
    const l = await this.repo.lane(id);
    if (l === null) throw new NotFoundError('Lane');
    const [v] = await this.laneViews([l]);
    return v;
  }

  private async names(rows: readonly { sourceWarehouseId: string; destWarehouseId: string; variantId: string }[]) {
    const [whs, vs] = await Promise.all([
      this.deps.warehousesService.findMany([...new Set(rows.flatMap((r) => [r.sourceWarehouseId, r.destWarehouseId]))]),
      this.deps.stockService.variantRows(rows.map((r) => r.variantId)),
    ]);
    return {
      wh: new Map(whs.map((w) => [w.id, { id: w.id, code: w.code, name: w.name }])),
      v: new Map(vs.map((x) => [x.variantId, { sku: x.sku, name: x.name }])),
    };
  }

  private async laneViews(rows: readonly LaneRow[]) {
    const n = await this.names(rows);
    return rows.map((l) => ({
      ...l,
      ruleLabel: l.ruleType === 'DEMAND' ? 'Demand-based transfer' : 'Reorder point',
      source: n.wh.get(l.sourceWarehouseId) ?? null,
      destination: n.wh.get(l.destWarehouseId) ?? null,
      sku: n.v.get(l.variantId)?.sku ?? null,
      name: n.v.get(l.variantId)?.name ?? null,
    }));
  }

  private async suggestionViews(rows: readonly SuggestionRow[]) {
    const n = await this.names(rows);
    return rows.map((s) => ({
      id: s.id,
      laneId: s.laneId,
      runDate: s.runDate.toISOString().slice(0, 10),
      source: n.wh.get(s.sourceWarehouseId) ?? null,
      destination: n.wh.get(s.destWarehouseId) ?? null,
      variantId: s.variantId,
      sku: n.v.get(s.variantId)?.sku ?? null,
      name: n.v.get(s.variantId)?.name ?? null,
      destAvailable: s.destAvailable,
      inboundQty: s.inboundQty,
      sourceAvailable: s.sourceAvailable,
      targetQty: s.targetQty,
      suggestedQty: s.suggestedQty,
      status: s.status,
      flagReason: s.flagReason,
      restockRequestId: s.restockRequestId,
      decidedBy: s.decidedBy,
      decidedAt: s.decidedAt,
    }));
  }
}
