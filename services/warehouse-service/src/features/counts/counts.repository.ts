import { ConflictError } from '@farmx/common/errors';
import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';

import { type StatusMap, type TeamTaskCount, type TeamTaskFilter, type TeamTaskRow, rawOf, teamTaskCountSql, teamTaskSql } from '../team/index.js';
import type { Cradle } from '@fastify/awilix';

import type { CountStatus } from './counts.rules.js';

export type CountRow = Prisma.WmsCountTaskGetPayload<object>;
export type CountLineRow = Prisma.WmsCountLineGetPayload<object>;
export type RecountRow = Prisma.WmsCountRecountGetPayload<object>;
export type ScheduleRow = Prisma.WmsCountScheduleGetPayload<object>;
export type CountCreate = Prisma.WmsCountTaskUncheckedCreateInput;
export type LineCreate = Prisma.WmsCountLineCreateManyInput;

export interface CountFilter {
  warehouseIds: 'ALL' | readonly string[];
  warehouseId?: string;
  statuses?: readonly CountStatus[];
  abcClass?: string;
  q?: string;
  from?: Date;
  to?: Date;
  after?: [string, string];
  /** D-78 C29: counts of one zone (scope) / of these ids (category filter, resolved by the service). */
  zoneId?: string;
  ids?: readonly string[];
  offset?: number | null;
  limit: number;
}
const OPEN: Prisma.WmsCountTaskWhereInput = { status: { notIn: ['COMPLETED', 'CANCELLED'] } };
const scoped = (warehouseIds: 'ALL' | readonly string[], warehouseId?: string): Prisma.WmsCountTaskWhereInput => ({
  ...(warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...warehouseIds] } }),
  ...(warehouseId === undefined ? {} : { warehouseId }),
});

/** D-74 W13: only this feature touches the warehouse_count_* tables. */
const COUNT_STATUS: StatusMap = {
  OPEN: ['SCHEDULED', 'FROZEN'],
  IN_PROGRESS: ['IN_PROGRESS', 'RECOUNT'],
  NEEDS_REVIEW: ['VARIANCE', 'PENDING_APPROVAL'],
  DONE: ['COMPLETED'],
  CANCELLED: ['CANCELLED'],
};

export class CountsRepository {
  private readonly db: Cradle['db'];

  constructor(deps: Pick<Cradle, 'db'>) {
    this.db = deps.db;
  }

  /** D-74 alerts: open counts past their due time, or frozen since before `frozenBefore`. */
  dueOrFrozen(frozenBefore: Date, limit: number) {
    return this.db.wmsCountTask.findMany({
      where: {
        OR: [
          { status: { in: ['SCHEDULED', 'FROZEN', 'IN_PROGRESS', 'RECOUNT'] }, dueAt: { lt: new Date() } },
          { status: { in: ['FROZEN', 'IN_PROGRESS', 'VARIANCE', 'RECOUNT', 'PENDING_APPROVAL'] }, frozenAt: { lt: frozenBefore } },
        ],
      },
      select: { id: true, warehouseId: true, countNo: true, scopeLabel: true, status: true, dueAt: true, frozenAt: true },
      orderBy: { id: 'asc' },
      take: limit,
    });
  }

  // ── counts ──

  create(tx: Tx, data: Omit<CountCreate, 'scope'> & { scope: object }) {
    return tx.wmsCountTask.create({ data: { ...data, scope: data.scope } });
  }

  /** D-75: a live count that already covers the bin (short-pick recount requests dedupe on it). */
  async openForBin(tx: Tx, warehouseId: string, binId: string): Promise<string | null> {
    const [r] = await tx.$queryRaw<{ id: string }[]>`SELECT "id"::text AS id FROM "warehouse_count_tasks"
      WHERE "warehouseId" = ${warehouseId}::uuid AND ${binId}::uuid = ANY("binIds")
        AND "status"::text IN ('SCHEDULED', 'FROZEN', 'IN_PROGRESS', 'VARIANCE', 'RECOUNT', 'PENDING_APPROVAL') LIMIT 1`;
    return r?.id ?? null;
  }

  get(id: string, tx?: Tx) {
    return withPrismaErrors(() => (tx ?? this.db).wmsCountTask.findUnique({ where: { id } }));
  }

  byKey(field: 'createKey' | 'submitKey', key: string) {
    return field === 'createKey'
      ? this.db.wmsCountTask.findUnique({ where: { createKey: key } })
      : this.db.wmsCountTask.findUnique({ where: { submitKey: key } });
  }

  async lock(tx: Tx, id: string): Promise<CountRow | null> {
    await tx.$queryRaw`SELECT "id" FROM "warehouse_count_tasks" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsCountTask.findUnique({ where: { id } });
  }

  /** Version-guarded update (the row is locked by the caller). */
  async update(tx: Tx, id: string, data: Prisma.WmsCountTaskUncheckedUpdateInput, expectedVersion?: number) {
    const r = await tx.wmsCountTask.updateMany({
      where: { id, ...(expectedVersion === undefined ? {} : { version: expectedVersion }) },
      data: { ...data, version: { increment: 1 } },
    });
    if (r.count === 0) throw new ConflictError('The count changed', { details: { reason: 'VERSION_CONFLICT' } });
  }

  private listWhere(f: CountFilter): Prisma.WmsCountTaskWhereInput {
    const q = f.q?.trim();
    return {
        ...(f.zoneId === undefined ? {} : { scope: { path: ['zoneId'], equals: f.zoneId } }),
        ...(f.ids === undefined ? {} : { id: { in: [...f.ids] } }),
        ...(f.warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...f.warehouseIds] } }),
        ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
        ...(f.statuses === undefined ? {} : { status: { in: [...f.statuses] } }),
        ...(f.abcClass === undefined ? {} : { abcClass: f.abcClass }),
        ...(q === undefined || q === '' ? {} : { OR: [{ countNo: { startsWith: q.toUpperCase() } }, { scopeLabel: { contains: q, mode: 'insensitive' } }] }),
        ...(f.from === undefined ? {} : { createdAt: { gte: f.from, lt: f.to } }),
        ...(f.after === undefined
          ? {}
          : { AND: [{ OR: [{ createdAt: { lt: new Date(f.after[0]) } }, { createdAt: new Date(f.after[0]), id: { lt: f.after[1] } }] }] }),
    };
  }

  list(f: CountFilter) {
    return this.db.wmsCountTask.findMany({
      where: this.listWhere(f),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(typeof f.offset === 'number' ? { skip: f.offset } : {}),
      take: f.limit + 1,
    });
  }

  /** Page-number total (capped at 10,000). */
  async countList(f: CountFilter): Promise<number> {
    return (await this.db.wmsCountTask.findMany({ where: this.listWhere(f), select: { id: true }, take: 10_001 })).length;
  }

  /** D-78 C29: SKU counts of these variants (category filter). shortcut: newest 1,000 counts, add a variantId column when a category holds more. */
  async idsOfVariants(variantIds: readonly string[]): Promise<string[]> {
    if (variantIds.length === 0) return [];
    const rows = await this.db.$queryRaw<{ id: string }[]>`SELECT "id"::text AS id FROM "warehouse_count_tasks"
      WHERE "countType"::text = 'SKU' AND "scope"->>'variantId' = ANY(${[...variantIds]}::text[])
      ORDER BY "createdAt" DESC LIMIT 1000`;
    return rows.map((r) => r.id);
  }

  /** D-78 C02: when each position was last counted (variant index first, then the positions). */
  async lastCounted(variantIds: readonly string[], positionIds: readonly string[]) {
    if (positionIds.length === 0) return new Map<string, Date>();
    const rows = await this.db.wmsCountLine.groupBy({
      by: ['positionId'],
      where: { variantId: { in: [...new Set(variantIds)] }, positionId: { in: [...positionIds] }, countedAt: { not: null } },
      _max: { countedAt: true },
    });
    return new Map(rows.flatMap((r) => (r.positionId === null || r._max.countedAt === null ? [] : [[r.positionId, r._max.countedAt] as const])));
  }

  /** D-78 N13: newest open SKU count per variant. */
  async openSkuCounts(variantIds: readonly string[], warehouseIds: 'ALL' | readonly string[], warehouseId?: string) {
    if (variantIds.length === 0) return new Map<string, string>();
    const wh =
      warehouseId !== undefined
        ? Prisma.sql`AND "warehouseId" = ${warehouseId}::uuid`
        : warehouseIds === 'ALL'
          ? Prisma.empty
          : Prisma.sql`AND "warehouseId" = ANY(${[...warehouseIds]}::uuid[])`;
    const rows = await this.db.$queryRaw<{ id: string; variantId: string }[]>`
      SELECT "id"::text AS "id", "scope"->>'variantId' AS "variantId" FROM "warehouse_count_tasks"
      WHERE "status"::text NOT IN ('COMPLETED', 'CANCELLED') AND "countType"::text = 'SKU'
        AND "scope"->>'variantId' = ANY(${[...variantIds]}::text[]) ${wh}
      ORDER BY "createdAt"`;
    return new Map(rows.map((r) => [r.variantId, r.id]));
  }

  /** D-78 C29: lines and system units per count (items to count). */
  async lineTotals(countIds: readonly string[]) {
    if (countIds.length === 0) return new Map<string, { lines: number; units: number }>();
    const rows = await this.db.wmsCountLine.groupBy({ by: ['countId'], where: { countId: { in: [...countIds] } }, _count: { _all: true }, _sum: { systemQty: true } });
    return new Map(rows.map((r) => [r.countId, { lines: r._count._all, units: r._sum.systemQty ?? 0 }]));
  }

  /** D-78 C29 planner KPIs: due / overdue / ABC focus of open counts, units under count, completed vs the 7 days before. */
  async planner(warehouseIds: 'ALL' | readonly string[], warehouseId: string | undefined, weekEnd: Date, now: Date) {
    const w = scoped(warehouseIds, warehouseId);
    const d7 = new Date(now.getTime() - 7 * 86_400_000);
    const d14 = new Date(now.getTime() - 14 * 86_400_000);
    const t = this.db.wmsCountTask;
    const [open, classA, dueThisWeek, overdue, paused, done, donePrev, openIds] = await Promise.all([
      t.count({ where: { ...w, ...OPEN } }),
      t.count({ where: { ...w, ...OPEN, abcClass: 'A' } }),
      t.count({ where: { ...w, ...OPEN, dueAt: { gte: now, lt: weekEnd } } }),
      t.count({ where: { ...w, ...OPEN, dueAt: { lt: now } } }),
      t.count({ where: { ...w, ...OPEN, pausedAt: { not: null } } }),
      t.count({ where: { ...w, status: 'COMPLETED', completedAt: { gte: d7 } } }),
      t.count({ where: { ...w, status: 'COMPLETED', completedAt: { gte: d14, lt: d7 } } }),
      // shortcut: units of the 2,000 newest open counts; a warehouse never has that many open.
      t.findMany({ where: { ...w, ...OPEN }, select: { id: true }, orderBy: { createdAt: 'desc' }, take: 2_000 }),
    ]);
    const units = await this.db.wmsCountLine.aggregate({ where: { countId: { in: openIds.map((c) => c.id) } }, _sum: { systemQty: true } });
    return { open, classA, dueThisWeek, overdue, paused, done, donePrev, totalUnits: units._sum.systemQty ?? 0 };
  }

  /** D-78 N14: submitted counts of one SKU, newest first (one row per count). */
  history(variantId: string, warehouseIds: 'ALL' | readonly string[], warehouseId: string | undefined, limit: number) {
    const wh =
      warehouseId !== undefined
        ? Prisma.sql`AND t."warehouseId" = ${warehouseId}::uuid`
        : warehouseIds === 'ALL'
          ? Prisma.empty
          : Prisma.sql`AND t."warehouseId" = ANY(${[...warehouseIds]}::uuid[])`;
    return this.db.$queryRaw<
      { countId: string; countNo: string; countType: string; warehouseId: string; countedAt: Date; systemQty: number; countedQty: number; countedBy: string | null }[]
    >`SELECT t."id"::text AS "countId", t."countNo", t."countType"::text AS "countType", t."warehouseId"::text AS "warehouseId",
        MAX(l."countedAt") AS "countedAt", SUM(l."systemQty")::int AS "systemQty",
        SUM(COALESCE(l."recountQty", l."countedQty", 0))::int AS "countedQty", MAX(l."countedBy"::text) AS "countedBy"
      FROM "warehouse_count_lines" l JOIN "warehouse_count_tasks" t ON t."id" = l."countId"
      WHERE l."variantId" = ${variantId}::uuid AND l."countedAt" IS NOT NULL AND t."submittedAt" IS NOT NULL AND t."status"::text <> 'CANCELLED' ${wh}
      GROUP BY t."id" ORDER BY MAX(l."countedAt") DESC LIMIT ${limit}`;
  }

  /** Open counts per status (KPI cards). */
  async statusCounts(warehouseIds: 'ALL' | readonly string[], warehouseId?: string) {
    const rows = await this.db.wmsCountTask.groupBy({
      by: ['status'],
      where: {
        status: { notIn: ['COMPLETED', 'CANCELLED'] },
        ...(warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...warehouseIds] } }),
        ...(warehouseId === undefined ? {} : { warehouseId }),
      },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.status, r._count._all]));
  }

  /** Open counts per counter at a warehouse (operator load). */
  async load(warehouseId: string) {
    const rows = await this.db.wmsCountTask.groupBy({
      by: ['counterId'],
      where: { warehouseId, counterId: { not: null }, status: { in: ['SCHEDULED', 'FROZEN', 'IN_PROGRESS'] } },
      _count: { _all: true },
    });
    const recounts = await this.db.wmsCountRecount.groupBy({
      by: ['counterId'],
      where: { status: 'OPEN', countId: { in: (await this.db.wmsCountTask.findMany({ where: { warehouseId, status: 'RECOUNT' }, select: { id: true } })).map((c) => c.id) } },
      _count: { _all: true },
    });
    const out = new Map<string, number>();
    for (const r of [...rows, ...recounts]) if (r.counterId !== null) out.set(r.counterId, (out.get(r.counterId) ?? 0) + r._count._all);
    return out;
  }

  /** D-78 C05: counts each user finished since `since`. */
  async doneSince(warehouseId: string, since: Date): Promise<Map<string, number>> {
    const rows = await this.db.wmsCountTask.groupBy({
      by: ['counterId'],
      where: { warehouseId, completedAt: { gte: since }, counterId: { not: null } },
      _count: { _all: true },
    });
    return new Map(rows.flatMap((r) => (r.counterId === null ? [] : [[r.counterId, r._count._all] as const])));
  }

  /** Counts a user counts (open, or closed since `since`) — "my tasks". */
  mine(userId: string, warehouseIds: 'ALL' | readonly string[], since: Date, warehouseId?: string) {
    return this.db.wmsCountTask.findMany({
      where: {
        ...scoped(warehouseIds, warehouseId),
        AND: [
          { OR: [{ counterId: userId }, { counterIds: { has: userId } }] },
          { OR: [{ status: { in: ['SCHEDULED', 'FROZEN', 'IN_PROGRESS'] } }, { submittedAt: { gte: since } }] },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
  }

  /** Counts whose recount a user owns (open). */
  async myRecounts(userId: string) {
    const rc = await this.db.wmsCountRecount.findMany({ where: { counterId: userId, status: 'OPEN' }, select: { countId: true }, take: 100 });
    if (rc.length === 0) return [];
    return this.db.wmsCountTask.findMany({ where: { id: { in: rc.map((r) => r.countId) } } });
  }

  // ── lines ──

  async createLines(tx: Tx, rows: readonly LineCreate[]) {
    if (rows.length > 0) await tx.wmsCountLine.createMany({ data: [...rows] });
  }

  lines(countId: string, tx?: Tx) {
    return (tx ?? this.db).wmsCountLine.findMany({ where: { countId }, orderBy: { lineNo: 'asc' } });
  }

  async setCounted(tx: Tx, rows: readonly { id: string; countedQty: number }[], userId: string) {
    const at = new Date();
    for (const r of rows) await tx.wmsCountLine.update({ where: { id: r.id }, data: { countedQty: r.countedQty, countedBy: userId, countedAt: at } });
  }

  async setRecounted(tx: Tx, rows: readonly { id: string; recountQty: number }[], userId: string) {
    const at = new Date();
    for (const r of rows) await tx.wmsCountLine.update({ where: { id: r.id }, data: { recountQty: r.recountQty, countedBy: userId, countedAt: at } });
  }

  // ── recounts ──

  async createRecount(tx: Tx, data: Prisma.WmsCountRecountUncheckedCreateInput) {
    try {
      return await tx.wmsCountRecount.create({ data });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
        throw new ConflictError('A recount of this count is already open', { details: { reason: 'RECOUNT_OPEN' } });
      throw e;
    }
  }

  recount(id: string, tx?: Tx) {
    return (tx ?? this.db).wmsCountRecount.findUnique({ where: { id } });
  }

  recountsOf(countId: string) {
    return this.db.wmsCountRecount.findMany({ where: { countId }, orderBy: { createdAt: 'asc' } });
  }

  async updateRecount(tx: Tx, id: string, data: Prisma.WmsCountRecountUncheckedUpdateInput) {
    await tx.wmsCountRecount.update({ where: { id }, data });
  }

  async cancelOpenRecounts(tx: Tx, countId: string) {
    await tx.wmsCountRecount.updateMany({ where: { countId, status: 'OPEN' }, data: { status: 'CANCELLED' } });
  }

  // ── schedules ──

  schedules(warehouseIds: 'ALL' | readonly string[], warehouseId?: string) {
    return this.db.wmsCountSchedule.findMany({
      where: {
        ...(warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...warehouseIds] } }),
        ...(warehouseId === undefined ? {} : { warehouseId }),
      },
      orderBy: [{ nextCountAt: 'asc' }, { id: 'asc' }],
      take: 500,
    });
  }

  schedule(id: string, tx?: Tx) {
    return (tx ?? this.db).wmsCountSchedule.findUnique({ where: { id } });
  }

  async lockSchedule(tx: Tx, id: string): Promise<ScheduleRow | null> {
    await tx.$queryRaw`SELECT "id" FROM "warehouse_count_schedules" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsCountSchedule.findUnique({ where: { id } });
  }

  createSchedule(tx: Tx, data: Prisma.WmsCountScheduleUncheckedCreateInput) {
    return tx.wmsCountSchedule.create({ data });
  }

  async updateSchedule(tx: Tx, id: string, data: Prisma.WmsCountScheduleUncheckedUpdateInput, expectedVersion?: number) {
    const r = await tx.wmsCountSchedule.updateMany({
      where: { id, ...(expectedVersion === undefined ? {} : { version: expectedVersion }) },
      data: { ...data, version: { increment: 1 } },
    });
    if (r.count === 0) throw new ConflictError('The schedule changed', { details: { reason: 'VERSION_CONFLICT' } });
  }

  // ── D-78 N01 / N02: cycle counts in the team task list (lead counter = assignee) ──
  private teamTaskInner(f: TeamTaskFilter): Prisma.Sql {
    return Prisma.sql`SELECT c."id"::text AS "taskId", c."countNo" AS "taskNo", 'COUNT'::text AS type,
        ('Cycle count · ' || c."scopeLabel") AS title, c."scopeLabel" AS "refNo", c."counterId"::text AS "assigneeId",
        'STANDARD'::text AS priority,
        (CASE c."status"::text WHEN 'IN_PROGRESS' THEN 'IN_PROGRESS' WHEN 'RECOUNT' THEN 'IN_PROGRESS'
          WHEN 'VARIANCE' THEN 'NEEDS_REVIEW' WHEN 'PENDING_APPROVAL' THEN 'NEEDS_REVIEW'
          WHEN 'COMPLETED' THEN 'DONE' WHEN 'CANCELLED' THEN 'CANCELLED' ELSE 'OPEN' END) AS status,
        c."dueAt", c."completedAt" AS "doneAt", c."createdAt", c."version", ('counts/' || c."id") AS "deepLink"
      FROM "warehouse_count_tasks" c
      WHERE c."warehouseId" = ${f.warehouseId}::uuid AND c."status"::text = ANY(${rawOf(COUNT_STATUS, f.statuses)}::text[])`;
  }
  teamTasks(f: TeamTaskFilter, take: number): Promise<TeamTaskRow[]> {
    return this.db.$queryRaw<TeamTaskRow[]>(teamTaskSql(this.teamTaskInner(f), f, take));
  }
  teamTaskCounts(f: TeamTaskFilter & { doneSince: Date }, soon: Date): Promise<TeamTaskCount[]> {
    return this.db.$queryRaw<TeamTaskCount[]>(teamTaskCountSql(this.teamTaskInner(f), f.doneSince, soon));
  }
}
