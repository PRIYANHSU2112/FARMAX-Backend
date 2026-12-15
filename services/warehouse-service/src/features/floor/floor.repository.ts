import type { SlaRow } from '@farmx/common/metrics';
import { ConflictError } from '@farmx/common/errors';
import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';

import { type InboxFilter, type InboxRow, inboxSql } from '../approvals/index.js';

import { type StatusMap, type TeamTaskCount, type TeamTaskFilter, type TeamTaskRow, rawOf, teamTaskCountSql, teamTaskSql } from '../team/index.js';
import type { Cradle } from '@fastify/awilix';

import { OPEN_STATUSES, type TaskKind, type TaskStatus } from './floor.rules.js';

type Scope = 'ALL' | readonly string[];
const inScope = (scope: Scope, warehouseId?: string) =>
  warehouseId !== undefined
    ? { warehouseId }
    : scope === 'ALL'
      ? {}
      : { warehouseId: { in: [...scope] } };
const OPEN = [...OPEN_STATUSES];

export type TaskRow = Prisma.WmsFloorTaskGetPayload<object>;
export type ApprovalRow = Prisma.WmsFloorApprovalGetPayload<object>;
export type FloorTaskCreate = Prisma.WmsFloorTaskCreateManyInput;

export interface TaskFilter {
  warehouseId?: string;
  kind: TaskKind;
  statuses?: readonly TaskStatus[];
  storageClass?: string;
  receiptId?: string;
  batchIds?: readonly string[];
  assigneeId?: string;
  from?: Date;
  to?: Date;
  after?: [string, string];
  limit: number;
  /** D-78: task or CN number prefix; numbered page. */
  q?: string;
  offset?: number;
}

/** Only place that touches the floor tables (D-74 W8). */
const FLOOR_STATUS: StatusMap = {
  OPEN: ['OPEN', 'ASSIGNED'],
  IN_PROGRESS: ['IN_PROGRESS'],
  NEEDS_REVIEW: ['PENDING_APPROVAL'],
  DONE: ['DONE'],
  CANCELLED: ['CANCELLED'],
};

export class FloorRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** D-76 #74: put-away overrides (entered = asked, decided = approved or rejected; cancelled ones are left out). */
  async approvalSlaRows(scope: 'ALL' | readonly string[], gte: Date, lt: Date): Promise<SlaRow[]> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsFloorApproval.findMany({
        where: {
          ...(scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } }),
          OR: [{ status: 'PENDING' }, { createdAt: { gte, lt }, decidedAt: { not: null } }],
        },
        select: { createdAt: true, decidedAt: true },
      }),
    );
    return rows.map((r) => ({ enteredAt: r.createdAt, decidedAt: r.decidedAt }));
  }

  // ── tasks ──

  /** Insert tasks; a live put-away of the same CN line / open replenishment is skipped (partial unique). */
  async createTasks(tx: Tx, rows: readonly Prisma.WmsFloorTaskCreateManyInput[]): Promise<number> {
    if (rows.length === 0) return 0;
    return (await tx.wmsFloorTask.createMany({ data: [...rows], skipDuplicates: true })).count;
  }

  task(id: string, tx?: Tx): Promise<TaskRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsFloorTask.findUnique({ where: { id } }));
  }

  byNo(taskNo: string, tx?: Tx): Promise<TaskRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsFloorTask.findUnique({ where: { taskNo } }));
  }

  byKey(field: 'createKey' | 'confirmKey', key: string): Promise<TaskRow | null> {
    return withPrismaErrors(() =>
      field === 'createKey'
        ? this.db.wmsFloorTask.findUnique({ where: { createKey: key } })
        : this.db.wmsFloorTask.findUnique({ where: { confirmKey: key } }),
    );
  }

  async lockTask(tx: Tx, id: string): Promise<TaskRow | null> {
    await tx.$queryRaw`SELECT "id" FROM "warehouse_floor_tasks" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsFloorTask.findUnique({ where: { id } });
  }

  updateTask(tx: Tx, id: string, data: Prisma.WmsFloorTaskUncheckedUpdateInput): Promise<TaskRow> {
    return tx.wmsFloorTask.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  tasksOfReceipt(receiptId: string, tx?: Tx): Promise<TaskRow[]> {
    return (tx ?? this.db).wmsFloorTask.findMany({ where: { receiptId, kind: 'PUTAWAY' } });
  }

  private taskWhere(scope: Scope, f: Omit<TaskFilter, 'after' | 'limit' | 'offset'>): Prisma.WmsFloorTaskWhereInput {
    const q = f.q?.trim().toUpperCase();
    return {
      ...inScope(scope, f.warehouseId),
      kind: f.kind,
      ...(f.statuses === undefined ? {} : { status: { in: [...f.statuses] } }),
      ...(f.storageClass === undefined ? {} : { storageClass: f.storageClass }),
      ...(f.receiptId === undefined ? {} : { receiptId: f.receiptId }),
      ...(f.batchIds === undefined ? {} : { batchId: { in: [...f.batchIds] } }),
      ...(f.assigneeId === undefined ? {} : { assigneeId: f.assigneeId }),
      ...(f.from === undefined
        ? {}
        : { createdAt: { gte: f.from, ...(f.to === undefined ? {} : { lt: f.to }) } }),
      ...(q === undefined || q === ''
        ? {}
        : { AND: [{ OR: [{ taskNo: { startsWith: q } }, { cnNo: { startsWith: q } }] }] }),
    };
  }

  list(scope: Scope, f: TaskFilter): Promise<TaskRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsFloorTask.findMany({
        where: {
          ...this.taskWhere(scope, f),
          ...(f.after === undefined
            ? {}
            : {
                OR: [
                  { createdAt: { lt: new Date(f.after[0]) } },
                  { createdAt: new Date(f.after[0]), id: { lt: f.after[1] } },
                ],
              }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: f.limit + 1,
        ...(f.offset === undefined ? {} : { skip: f.offset }),
      }),
    );
  }

  countTasks(scope: Scope, f: Omit<TaskFilter, 'after' | 'limit' | 'offset'>): Promise<number> {
    return this.db.wmsFloorTask.count({ where: this.taskWhere(scope, f), take: 10_001 });
  }

  /**
   * D-78 C21: tasks finished today / yesterday (IST `dayStart`).
   * shortcut: only tasks created in the last 30 days are counted, so the status + createdAt index serves it.
   */
  async doneCounts(scope: Scope, kind: TaskKind, warehouseId: string | undefined, dayStart: Date) {
    const rows = await this.db.$queryRaw<{ today: number; yesterday: number }[]>`
      SELECT count(*) FILTER (WHERE "completedAt" >= ${dayStart})::int AS "today",
        count(*) FILTER (WHERE "completedAt" >= ${new Date(dayStart.getTime() - 86_400_000)} AND "completedAt" < ${dayStart})::int AS "yesterday"
      FROM "warehouse_floor_tasks"
      WHERE "kind" = ${kind}::"WmsFloorTaskKind" AND "status" = 'DONE'
        AND "createdAt" >= ${new Date(dayStart.getTime() - 30 * 86_400_000)}
      ${warehouseId !== undefined ? Prisma.sql`AND "warehouseId" = ${warehouseId}::uuid` : scope === 'ALL' ? Prisma.empty : Prisma.sql`AND "warehouseId" = ANY(${[...scope]}::uuid[])`}`;
    return rows[0] ?? { today: 0, yesterday: 0 };
  }

  async summary(scope: Scope, kind: TaskKind, warehouseId?: string) {
    const rows = await this.db.$queryRaw<
      {
        awaiting: number;
        cold: number;
        assigned: number;
        ready: number;
        inProgress: number;
        pendingApproval: number;
        exceptions: number;
      }[]
    >`
      SELECT count(*) FILTER (WHERE "status" = 'OPEN')::int AS "awaiting",
        count(*) FILTER (WHERE "storageClass" LIKE 'CC%')::int AS "cold",
        count(*) FILTER (WHERE "assigneeId" IS NOT NULL)::int AS "assigned",
        count(*) FILTER (WHERE "scannedQty" < "qty" AND "status" IN ('ASSIGNED', 'IN_PROGRESS'))::int AS "ready",
        count(*) FILTER (WHERE "status" = 'IN_PROGRESS')::int AS "inProgress",
        count(*) FILTER (WHERE "status" = 'PENDING_APPROVAL')::int AS "pendingApproval",
        count(*) FILTER (WHERE "status" = 'PENDING_APPROVAL' OR "dueAt" < now())::int AS "exceptions"
      FROM "warehouse_floor_tasks"
      WHERE "kind" = ${kind}::"WmsFloorTaskKind" AND "status"::text = ANY(${OPEN}::text[])
      ${warehouseId !== undefined ? Prisma.sql`AND "warehouseId" = ${warehouseId}::uuid` : scope === 'ALL' ? Prisma.empty : Prisma.sql`AND "warehouseId" = ANY(${[...scope]}::uuid[])`}`;
    return (
      rows[0] ?? {
        awaiting: 0,
        cold: 0,
        assigned: 0,
        ready: 0,
        inProgress: 0,
        pendingApproval: 0,
        exceptions: 0,
      }
    );
  }

  /** D-74 dashboards: open tasks per kind and tasks done since `since`. */
  async facts(scope: Scope, warehouseId: string | undefined, since: Date) {
    const rows = await this.db.$queryRaw<{ kind: TaskKind; open: number; done: number }[]>`
      SELECT "kind"::text AS "kind", count(*) FILTER (WHERE "status"::text = ANY(${OPEN}::text[]))::int AS "open",
             count(*) FILTER (WHERE "status" = 'DONE' AND "completedAt" >= ${since})::int AS "done"
      FROM "warehouse_floor_tasks"
      WHERE ("status"::text = ANY(${OPEN}::text[]) OR "completedAt" >= ${since}) ${warehouseId !== undefined ? Prisma.sql`AND "warehouseId" = ${warehouseId}::uuid` : scope === 'ALL' ? Prisma.empty : Prisma.sql`AND "warehouseId" = ANY(${[...scope]}::uuid[])`}
      GROUP BY 1`;
    const out: Record<TaskKind, { open: number; done: number }> = {
      PUTAWAY: { open: 0, done: 0 },
      REPLENISH: { open: 0, done: 0 },
      BIN_TRANSFER: { open: 0, done: 0 },
    };
    for (const r of rows) out[r.kind] = { open: r.open, done: r.done };
    return out;
  }

  /** Units held on bins by open tasks (capacity), per bin × SKU; `exceptTaskId` = the caller's own. */
  /** Open floor tasks touching these bins (count freeze preview). */
  openInBins(binIds: readonly string[]) {
    if (binIds.length === 0) return Promise.resolve(0);
    const ids = [...new Set(binIds)];
    return this.db.wmsFloorTask.count({
      where: {
        status: { in: [...OPEN] },
        OR: [
          { allocatedBinId: { in: ids } },
          { destBinId: { in: ids } },
          { sourceBinId: { in: ids } },
        ],
      },
    });
  }

  allocations(binIds: readonly string[], exceptTaskId: string | null, tx?: Tx) {
    if (binIds.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).$queryRaw<{ binId: string; variantId: string; qty: number }[]>`
      SELECT "allocatedBinId" AS "binId", "variantId", sum("allocatedQty")::int AS "qty"
      FROM "warehouse_floor_tasks"
      WHERE "allocatedBinId" = ANY(${[...new Set(binIds)]}::uuid[])
        AND "status"::text = ANY(${OPEN}::text[]) AND "allocatedQty" > 0
        ${exceptTaskId === null ? Prisma.empty : Prisma.sql`AND "id" <> ${exceptTaskId}::uuid`}
      GROUP BY 1, 2`;
  }

  /** Open floor tasks per assignee and kind (operator load). */
  async load(warehouseId: string): Promise<Map<string, Record<TaskKind, number>>> {
    const rows = await this.db.wmsFloorTask.groupBy({
      by: ['assigneeId', 'kind'],
      where: { warehouseId, status: { in: OPEN }, assigneeId: { not: null } },
      _count: { _all: true },
    });
    const out = new Map<string, Record<TaskKind, number>>();
    for (const r of rows) {
      if (r.assigneeId === null) continue;
      const m = out.get(r.assigneeId) ?? { PUTAWAY: 0, REPLENISH: 0, BIN_TRANSFER: 0 };
      m[r.kind] = r._count._all;
      out.set(r.assigneeId, m);
    }
    return out;
  }

  /** D-78 C05: floor tasks each user finished since `since`. */
  async doneSince(warehouseId: string, since: Date): Promise<Map<string, number>> {
    const rows = await this.db.wmsFloorTask.groupBy({
      by: ['assigneeId'],
      where: { warehouseId, status: 'DONE', completedAt: { gte: since }, assigneeId: { not: null } },
      _count: { _all: true },
    });
    return new Map(rows.flatMap((r) => (r.assigneeId === null ? [] : [[r.assigneeId, r._count._all] as const])));
  }

  /** The caller's open tasks + tasks finished since `since` (my tasks / my stats). */
  mine(userId: string, scope: Scope, since: Date, warehouseId?: string): Promise<TaskRow[]> {
    return this.db.wmsFloorTask.findMany({
      where: {
        ...inScope(scope, warehouseId),
        OR: [
          { assigneeId: userId, status: { in: OPEN } },
          { assigneeId: userId, completedAt: { gte: since } },
        ],
      },
      orderBy: [{ createdAt: 'asc' }],
      take: 200,
    });
  }

  // ── unit claims (one open task per unit QR) ──

  /** Claims `codes` for the task; returns the codes newly claimed and those held by other tasks. */
  async claim(tx: Tx, taskId: string, codes: readonly string[]) {
    const fresh = await tx.$queryRaw<{ unitCode: string }[]>`
      INSERT INTO "warehouse_unit_claims" ("unitCode", "taskId", "createdAt")
      SELECT c, ${taskId}::uuid, now() FROM unnest(${[...new Set(codes)]}::text[]) AS c
      ON CONFLICT ("unitCode") DO NOTHING
      RETURNING "unitCode"`;
    const got = new Set(fresh.map((r) => r.unitCode));
    const rest = codes.filter((c) => !got.has(c));
    const held =
      rest.length === 0
        ? []
        : await tx.wmsUnitClaim.findMany({
            where: { unitCode: { in: rest } },
            select: { unitCode: true, taskId: true },
          });
    return {
      fresh: [...got],
      own: held.filter((h) => h.taskId === taskId).map((h) => h.unitCode),
      others: held.filter((h) => h.taskId !== taskId),
    };
  }

  async claimsOf(taskId: string, tx?: Tx): Promise<string[]> {
    const rows = await (tx ?? this.db).wmsUnitClaim.findMany({
      where: { taskId },
      select: { unitCode: true },
      orderBy: { unitCode: 'asc' },
    });
    return rows.map((r) => r.unitCode);
  }

  async releaseClaims(tx: Tx, taskId: string): Promise<void> {
    await tx.wmsUnitClaim.deleteMany({ where: { taskId } });
  }

  // ── scans (append-only) ──

  async insertScan(tx: Tx | null, data: Prisma.WmsFloorScanUncheckedCreateInput): Promise<void> {
    await (tx ?? this.db).wmsFloorScan.create({ data });
  }

  scans(taskId: string, limit = 100) {
    return this.db.wmsFloorScan.findMany({
      where: { taskId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  // ── approvals (OVR) ──

  createApproval(tx: Tx, data: Prisma.WmsFloorApprovalUncheckedCreateInput): Promise<ApprovalRow> {
    return tx.wmsFloorApproval.create({ data });
  }

  approval(id: string, tx?: Tx): Promise<ApprovalRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsFloorApproval.findUnique({ where: { id } }));
  }

  async lockApproval(tx: Tx, id: string): Promise<ApprovalRow | null> {
    await tx.$queryRaw`SELECT "id" FROM "warehouse_floor_approvals" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsFloorApproval.findUnique({ where: { id } });
  }

  updateApproval(
    tx: Tx,
    id: string,
    data: Prisma.WmsFloorApprovalUncheckedUpdateInput,
  ): Promise<ApprovalRow> {
    return tx.wmsFloorApproval.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  pendingApprovalOf(taskId: string, tx: Tx): Promise<ApprovalRow | null> {
    return tx.wmsFloorApproval.findFirst({ where: { taskId, status: 'PENDING' } });
  }

  approvals(
    scope: Scope,
    f: { warehouseId?: string; status?: string; after?: [string, string]; limit: number },
  ): Promise<ApprovalRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsFloorApproval.findMany({
        where: {
          ...inScope(scope, f.warehouseId),
          ...(f.status === undefined ? {} : { status: f.status as 'PENDING' }),
          ...(f.after === undefined
            ? {}
            : {
                OR: [
                  { createdAt: { lt: new Date(f.after[0]) } },
                  { createdAt: new Date(f.after[0]), id: { lt: f.after[1] } },
                ],
              }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: f.limit + 1,
      }),
    );
  }

  approvalsOf(taskIds: readonly string[]): Promise<ApprovalRow[]> {
    if (taskIds.length === 0) return Promise.resolve([]);
    return this.db.wmsFloorApproval.findMany({
      where: { taskId: { in: [...taskIds] } },
      orderBy: { createdAt: 'desc' },
    });
  }

  // ── strategy ──

  strategy(warehouseId: string) {
    return this.db.wmsPutawayStrategy.findUnique({ where: { warehouseId } });
  }

  /** Version-guarded upsert: `expectedVersion` 0 creates, otherwise it must match (409). */
  async saveStrategy(
    tx: Tx,
    warehouseId: string,
    rules: readonly object[],
    expectedVersion: number,
    auditNo: string,
    userId: string,
  ) {
    const current = await tx.wmsPutawayStrategy.findUnique({ where: { warehouseId } });
    if ((current?.version ?? 0) !== expectedVersion)
      throw new ConflictError('The strategy changed meanwhile; reload it', {
        details: { reason: 'VERSION_CONFLICT', version: current?.version ?? 0 },
      });
    if (current === null)
      return tx.wmsPutawayStrategy.create({
        data: { warehouseId, rules: rules, auditNo, version: 1, updatedBy: userId },
      });
    const n = await tx.wmsPutawayStrategy.updateMany({
      where: { warehouseId, version: expectedVersion },
      data: { rules: rules, auditNo, updatedBy: userId, version: { increment: 1 } },
    });
    if (n.count === 0)
      throw new ConflictError('The strategy changed meanwhile; reload it', {
        details: { reason: 'VERSION_CONFLICT' },
      });
    return tx.wmsPutawayStrategy.findUniqueOrThrow({ where: { warehouseId } });
  }

  // ── D-78 N01 / N02: put-away, replenishment and bin transfer tasks in the team task list ──
  private teamTaskInner(f: TeamTaskFilter, kinds: readonly string[]): Prisma.Sql {
    return Prisma.sql`SELECT f."id"::text AS "taskId", f."taskNo", f."kind"::text AS type,
        ((CASE f."kind"::text WHEN 'PUTAWAY' THEN 'Put away ' WHEN 'REPLENISH' THEN 'Replenish ' ELSE 'Bin transfer ' END) || f."qty" || ' units') AS title,
        COALESCE(f."cnNo", f."taskNo") AS "refNo", f."assigneeId"::text AS "assigneeId",
        (CASE f."priority" WHEN 'URGENT' THEN 'URGENT' WHEN 'HIGH' THEN 'HIGH' ELSE 'STANDARD' END) AS priority,
        (CASE f."status"::text WHEN 'IN_PROGRESS' THEN 'IN_PROGRESS' WHEN 'PENDING_APPROVAL' THEN 'NEEDS_REVIEW' WHEN 'DONE' THEN 'DONE' WHEN 'CANCELLED' THEN 'CANCELLED' ELSE 'OPEN' END) AS status,
        f."dueAt", f."completedAt" AS "doneAt", f."createdAt", f."version", ('floor/tasks/' || f."id") AS "deepLink"
      FROM "warehouse_floor_tasks" f
      WHERE f."warehouseId" = ${f.warehouseId}::uuid AND f."kind"::text = ANY(${[...kinds]}::text[])
        AND f."status"::text = ANY(${rawOf(FLOOR_STATUS, f.statuses)}::text[])`;
  }
  teamTasks(f: TeamTaskFilter, kinds: readonly string[], take: number): Promise<TeamTaskRow[]> {
    return this.db.$queryRaw<TeamTaskRow[]>(teamTaskSql(this.teamTaskInner(f, kinds), f, take));
  }
  teamTaskCounts(f: TeamTaskFilter & { doneSince: Date }, soon: Date): Promise<TeamTaskCount[]> {
    return this.db.$queryRaw<TeamTaskCount[]>(
      teamTaskCountSql(this.teamTaskInner(f, ['PUTAWAY', 'REPLENISH', 'BIN_TRANSFER']), f.doneSince, soon),
    );
  }

  /** D-78 N03: the caller's requests in the approvals inbox. */
  inboxRows(f: InboxFilter, take: number): Promise<InboxRow[]> {
    return this.db.$queryRaw<InboxRow[]>(inboxSql(Prisma.sql`SELECT 'PUTAWAY_OVERRIDE'::text AS subject, a."id", a."approvalNo" AS "refNo",
        ('Put-away ' || lower(a."type") || ' · ' || a."reasonCode") AS title, a."requestedBy", a."createdAt" AS "requestedAt",
        a."status"::text AS status, a."decidedAt", a."warehouseId", ('floor/approvals/' || a."id") AS "deepLink"
      FROM "warehouse_floor_approvals" a`, f, take));
  }
}
