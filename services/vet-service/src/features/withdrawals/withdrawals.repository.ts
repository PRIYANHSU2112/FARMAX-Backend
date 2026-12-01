import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

export type CourseRow = NonNullable<Awaited<ReturnType<WithdrawalsRepository['byId']>>>;

/** `vet_withdrawal_courses` + `vet_dose_logs`. */
export class WithdrawalsRepository {
  constructor(private readonly deps: { db: Database }) {}

  createMany(tx: Tx, rows: Prisma.WithdrawalCourseCreateManyInput[]) {
    return tx.withdrawalCourse.createMany({ data: rows, skipDuplicates: true });
  }

  byId(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).withdrawalCourse.findUnique({ where: { id } });
  }

  byIds(ids: readonly string[]) {
    return this.deps.db.withdrawalCourse.findMany({
      where: { id: { in: [...ids] } },
      orderBy: { shedName: 'asc' },
    });
  }

  async lock(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT "id" FROM "vet_withdrawal_courses" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.withdrawalCourse.findUnique({ where: { id } });
  }

  /** Courses of a farm created since `since` (the tracker drops long-safe ones). */
  ofFarm(farmId: string, since: Date) {
    return this.deps.db.withdrawalCourse.findMany({
      where: { farmId, createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  /** Every course, newest first (keyset on id). `open` = clearance not logged yet. */
  adminList(q: { farmId?: string; open?: boolean; cursor?: string; take: number }) {
    return this.deps.db.withdrawalCourse.findMany({
      where: {
        ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
        ...(q.open === undefined
          ? {}
          : q.open
            ? { clearanceLoggedAt: null }
            : { clearanceLoggedAt: { not: null } }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  ofRx(rxIds: readonly string[]) {
    if (rxIds.length === 0) return Promise.resolve([]);
    return this.deps.db.withdrawalCourse.findMany({ where: { rxId: { in: [...rxIds] } } });
  }

  async doseDates(courseIds: readonly string[], tx?: Tx): Promise<Map<string, Date[]>> {
    const out = new Map<string, Date[]>();
    if (courseIds.length === 0) return out;
    const rows = await (tx ?? this.deps.db).doseLog.findMany({
      where: { courseId: { in: [...courseIds] } },
      select: { courseId: true, date: true },
      orderBy: { date: 'asc' },
    });
    for (const r of rows) out.set(r.courseId, [...(out.get(r.courseId) ?? []), r.date]);
    return out;
  }

  setStarted(tx: Tx, id: string, startedOn: Date) {
    return tx.withdrawalCourse.updateMany({ where: { id, startedOn: null }, data: { startedOn } });
  }

  /** One dose per course and day: a double tap inserts nothing (count 0). */
  addDose(tx: Tx, courseId: string, date: Date, loggedBy: string) {
    return tx.doseLog.createMany({ data: [{ courseId, date, loggedBy }], skipDuplicates: true });
  }

  clear(tx: Tx, id: string, by: string, note: string) {
    return tx.withdrawalCourse.updateMany({
      where: { id, clearanceLoggedAt: null },
      data: { clearanceLoggedAt: new Date(), clearanceLoggedBy: by, clearanceNote: note },
    });
  }
}
