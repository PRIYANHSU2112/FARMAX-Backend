import type { DecisionListQuery } from './release.types.js';
import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

const withTasks = { tasks: true } as const;

/** `quality_batch_states`, `quality_decisions`, `quality_decision_tasks`, `quality_notices`. */
export class ReleaseRepository {
  constructor(private readonly deps: { db: Database }) {}

  // ── batch state ──
  state(batchId: string, tx?: Tx) {
    return (tx ?? this.deps.db).qaBatchState.findUnique({ where: { batchId } });
  }
  states(batchIds: readonly string[]) {
    return this.deps.db.qaBatchState.findMany({ where: { batchId: { in: [...batchIds] } } });
  }
  ensureState(tx: Tx, batchId: string) {
    return tx.qaBatchState.upsert({ where: { batchId }, create: { batchId }, update: {} });
  }
  /** D-76: locks the row and bumps `certSeq`, so a later emit reads a later certificate state. */
  nextCertSeq(tx: Tx, batchId: string) {
    return tx.qaBatchState.upsert({
      where: { batchId },
      create: { batchId, certSeq: 1 },
      update: { certSeq: { increment: 1 } },
    });
  }
  ensureStates(tx: Tx, batchIds: readonly string[]) {
    return tx.qaBatchState.createMany({
      data: batchIds.map((batchId) => ({ batchId })),
      skipDuplicates: true,
    });
  }
  /** The concurrency gate: UPDATE … WHERE version = expected. False = someone decided first. */
  async updateStateVersioned(
    tx: Tx,
    batchId: string,
    version: number,
    data: Prisma.QaBatchStateUncheckedUpdateManyInput,
  ) {
    const n = await tx.qaBatchState.updateMany({
      where: { batchId, version },
      data: { ...data, version: { increment: 1 } },
    });
    return n.count === 1;
  }
  setLastDecision(tx: Tx, batchId: string, decisionId: string) {
    return tx.qaBatchState.update({ where: { batchId }, data: { lastDecisionId: decisionId } });
  }

  // ── decisions ──
  decisionByKey(idempotencyKey: string) {
    return this.deps.db.qaDecision.findUnique({ where: { idempotencyKey }, include: withTasks });
  }
  decision(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).qaDecision.findUnique({ where: { id }, include: withTasks });
  }
  decisionsOfBatch(batchId: string) {
    return this.deps.db.qaDecision.findMany({
      where: { batchId },
      orderBy: { decidedAt: 'desc' },
      include: withTasks,
      take: 50,
    });
  }
  /** Every decision, newest first (keyset on the UUID v7 id). */
  search(q: Pick<DecisionListQuery, 'kind' | 'status' | 'batchId' | 'cursor'>, take: number) {
    return this.deps.db.qaDecision.findMany({
      where: {
        ...(q.kind === undefined ? {} : { kind: q.kind }),
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.batchId === undefined ? {} : { batchId: q.batchId }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take,
      select: {
        id: true,
        decisionNo: true,
        batchId: true,
        kind: true,
        status: true,
        remarks: true,
        decidedBy: true,
        decidedAt: true,
        completedAt: true,
        warehousesTotal: true,
        warehousesDone: true,
        warehousesFailed: true,
      },
    });
  }
  decisionsOf(
    batchIds: readonly string[],
    kinds: readonly ('RELEASE' | 'QUARANTINE' | 'RECALL')[],
  ) {
    return this.deps.db.qaDecision.findMany({
      where: { batchId: { in: [...batchIds] }, kind: { in: [...kinds] } },
      orderBy: { decidedAt: 'desc' },
    });
  }
  createDecision(tx: Tx, data: Prisma.QaDecisionUncheckedCreateInput) {
    return tx.qaDecision.create({ data });
  }
  updateDecision(tx: Tx, id: string, data: Prisma.QaDecisionUncheckedUpdateInput) {
    return tx.qaDecision.update({ where: { id }, data });
  }
  stuck(before: Date) {
    return this.deps.db.qaDecision.findMany({
      where: { status: 'APPLYING', decidedAt: { lt: before } },
      select: { id: true, decisionNo: true, batchId: true, decidedAt: true },
      take: 100,
    });
  }

  // ── tasks ──
  insertTasks(tx: Tx, decisionId: string, warehouseIds: readonly string[]) {
    return tx.qaDecisionTask.createMany({
      data: warehouseIds.map((warehouseId) => ({ decisionId, warehouseId })),
      skipDuplicates: true,
    });
  }
  upsertTask(
    tx: Tx,
    decisionId: string,
    warehouseId: string,
    data: Prisma.QaDecisionTaskUncheckedUpdateInput & {
      status: 'PENDING' | 'DONE' | 'FAILED' | 'NO_STOCK' | 'SUPERSEDED';
    },
  ) {
    return tx.qaDecisionTask.upsert({
      where: { decisionId_warehouseId: { decisionId, warehouseId } },
      create: {
        decisionId,
        warehouseId,
        ...(data as Omit<Prisma.QaDecisionTaskUncheckedCreateInput, 'decisionId' | 'warehouseId'>),
      },
      update: data,
    });
  }
  resetFailed(tx: Tx, decisionId: string, warehouseIds: readonly string[]) {
    return tx.qaDecisionTask.updateMany({
      where: { decisionId, warehouseId: { in: [...warehouseIds] }, status: 'FAILED' },
      data: { status: 'PENDING', lastError: null },
    });
  }

  // ── notices ──
  /** True when this (decision, user) notice is new. */
  async insertNotice(tx: Tx, decisionId: string, userId: string, orderNo: string | null): Promise<boolean> {
    const r = await tx.qaNotice.createMany({
      data: [{ decisionId, userId, orderNo }],
      skipDuplicates: true,
    });
    return r.count > 0;
  }

  // ── D-77 recall cases + notices ──
  createRecall(tx: Tx, data: Prisma.QaRecallUncheckedCreateInput) {
    return tx.qaRecall.create({ data });
  }
  recall(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).qaRecall.findUnique({ where: { id } });
  }
  async lockRecall(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "quality_recalls" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.qaRecall.findUnique({ where: { id } });
  }
  async updateRecall(tx: Tx, id: string, data: Prisma.QaRecallUncheckedUpdateInput) {
    await tx.qaRecall.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }
  openRecall(tx: Tx, batchId: string) {
    return tx.qaRecall.findFirst({ where: { batchId, status: { in: ['PENDING_APPROVAL', 'APPROVED'] } } });
  }
  recalls(q: { status?: string; batchId?: string; cursor?: string; limit: number }) {
    return this.deps.db.qaRecall.findMany({
      where: {
        ...(q.status === undefined ? {} : { status: q.status as 'PENDING_APPROVAL' }),
        ...(q.batchId === undefined ? {} : { batchId: q.batchId }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
    });
  }
  batchBuyers(batchId: string) {
    return this.deps.db.qaBatchBuyer.findMany({
      where: { batchId },
      select: { shipmentId: true, customerUserId: true, orderId: true, orderNo: true, warehouseId: true, qty: true, dispatchedAt: true },
      orderBy: { dispatchedAt: 'asc' },
      take: 5000,
    });
  }
  notices(decisionId: string) {
    return this.deps.db.qaNotice.findMany({ where: { decisionId }, orderBy: { sentAt: 'asc' } });
  }
  async noticeCounts(decisionIds: readonly string[], tx?: Tx): Promise<Map<string, { total: number; acked: number }>> {
    if (decisionIds.length === 0) return new Map();
    const rows = await (tx ?? this.deps.db).$queryRaw<{ decisionId: string; total: number; acked: number }[]>`
      SELECT "decisionId", count(*)::int AS total, count("ackAt")::int AS acked
      FROM "quality_notices" WHERE "decisionId" = ANY(${[...decisionIds]}::uuid[]) GROUP BY "decisionId"`;
    return new Map(rows.map((r) => [r.decisionId, { total: r.total, acked: r.acked }]));
  }
  /** Unacknowledged notices last sent ≥ 10 minutes ago, marked re-sent in the same statement. */
  resendDue(tx: Tx, decisionId: string) {
    return tx.$queryRaw<{ userId: string; orderNo: string | null; resendCount: number }[]>`
      UPDATE "quality_notices" SET "resendCount" = "resendCount" + 1, "lastSentAt" = now() AT TIME ZONE 'UTC'
      WHERE "decisionId" = ${decisionId}::uuid AND "ackAt" IS NULL AND "lastSentAt" < (now() AT TIME ZONE 'UTC') - interval '10 minutes'
      RETURNING "userId", "orderNo", "resendCount"`;
  }
  /** Buyer acknowledgement (idempotent). False when the buyer had no notice of that recall. */
  async ackNotice(decisionId: string, userId: string): Promise<boolean> {
    await this.deps.db.qaNotice.updateMany({ where: { decisionId, userId, ackAt: null }, data: { ackAt: new Date() } });
    return (await this.deps.db.qaNotice.count({ where: { decisionId, userId } })) > 0;
  }

  /** D-78 N23 */
  async stateCounts(batchIds?: readonly string[]): Promise<Map<string, number>> {
    const rows = await this.deps.db.qaBatchState.groupBy({
      by: ['state'],
      where: batchIds === undefined ? {} : { batchId: { in: [...batchIds] } },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.state, r._count._all]));
  }
  async batchIdsInState(state: 'QUARANTINED', batchIds?: readonly string[]): Promise<string[]> {
    const rows = await this.deps.db.qaBatchState.findMany({
      where: { state, ...(batchIds === undefined ? {} : { batchId: { in: [...batchIds] } }) },
      select: { batchId: true },
    });
    return rows.map((r) => r.batchId);
  }
  recallsSince(since: Date, batchIds?: readonly string[]) {
    return this.deps.db.qaRecall.count({
      where: {
        initiatedAt: { gte: since },
        status: { not: 'REJECTED' },
        ...(batchIds === undefined ? {} : { batchId: { in: [...batchIds] } }),
      },
    });
  }
}
