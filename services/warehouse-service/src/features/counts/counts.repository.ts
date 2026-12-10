import { ConflictError } from '@farmx/common/errors';
import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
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
  limit: number;
}

/** D-74 W13: only this feature touches the warehouse_count_* tables. */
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

  list(f: CountFilter) {
    const q = f.q?.trim();
    return this.db.wmsCountTask.findMany({
      where: {
        ...(f.warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...f.warehouseIds] } }),
        ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
        ...(f.statuses === undefined ? {} : { status: { in: [...f.statuses] } }),
        ...(f.abcClass === undefined ? {} : { abcClass: f.abcClass }),
        ...(q === undefined || q === '' ? {} : { OR: [{ countNo: { startsWith: q.toUpperCase() } }, { scopeLabel: { contains: q, mode: 'insensitive' } }] }),
        ...(f.from === undefined ? {} : { createdAt: { gte: f.from, lt: f.to } }),
        ...(f.after === undefined
          ? {}
          : { AND: [{ OR: [{ createdAt: { lt: new Date(f.after[0]) } }, { createdAt: new Date(f.after[0]), id: { lt: f.after[1] } }] }] }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: f.limit + 1,
    });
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

  /** Counts a user counts (open, or closed since `since`) — "my tasks". */
  mine(userId: string, warehouseIds: 'ALL' | readonly string[], since: Date, warehouseId?: string) {
    return this.db.wmsCountTask.findMany({
      where: {
        counterId: userId,
        ...(warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...warehouseIds] } }),
        ...(warehouseId === undefined ? {} : { warehouseId }),
        OR: [{ status: { in: ['SCHEDULED', 'FROZEN', 'IN_PROGRESS'] } }, { submittedAt: { gte: since } }],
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
}
