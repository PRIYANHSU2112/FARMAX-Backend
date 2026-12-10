import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

export type VisitRow = Prisma.LgxStopVisitGetPayload<object>;
export type VisitStatus = VisitRow['status'];

/** `logistics_stop_visits` + contact attempts (unique visit per shipment + attempt). */
export class VisitsRepository {
  constructor(private readonly deps: { db: Database }) {}

  /** The visit of this attempt, created when missing (a repeated start never duplicates it). */
  async openOrGet(tx: Tx, data: Prisma.LgxStopVisitUncheckedCreateInput): Promise<VisitRow> {
    await tx.lgxStopVisit.createMany({ data: [data], skipDuplicates: true });
    return tx.lgxStopVisit.findUniqueOrThrow({
      where: { shipmentId_attemptNo: { shipmentId: data.shipmentId, attemptNo: data.attemptNo } },
    });
  }

  /** Latest attempt of a shipment. */
  latest(shipmentId: string, tx?: Tx): Promise<VisitRow | null> {
    return (tx ?? this.deps.db).lgxStopVisit.findFirst({
      where: { shipmentId },
      orderBy: { attemptNo: 'desc' },
    });
  }

  async lock(tx: Tx, id: string): Promise<VisitRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "logistics_stop_visits" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.lgxStopVisit.findUnique({ where: { id } });
  }

  find(id: string): Promise<VisitRow | null> {
    return this.deps.db.lgxStopVisit.findUnique({ where: { id } });
  }

  /** Guarded change (status in `from`): false = someone acted first. */
  async transition(
    tx: Tx,
    id: string,
    from: readonly VisitStatus[],
    data: Prisma.LgxStopVisitUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await tx.lgxStopVisit.updateMany({
      where: { id, status: { in: [...from] } },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  }

  ofTrip(tripId: string, tx?: Tx): Promise<VisitRow[]> {
    return (tx ?? this.deps.db).lgxStopVisit.findMany({
      where: { tripId },
      orderBy: { startedAt: 'asc' },
    });
  }

  /** Visits the sync job must push to warehouse now. */
  dueForSync(now: Date, take: number): Promise<VisitRow[]> {
    return this.deps.db.lgxStopVisit.findMany({
      where: {
        status: { in: ['CONFIRMING', 'FAILING'] },
        OR: [{ nextSyncAt: null }, { nextSyncAt: { lte: now } }],
      },
      orderBy: { nextSyncAt: 'asc' },
      take,
    });
  }

  list(
    where: Prisma.LgxStopVisitWhereInput,
    cursor: string | undefined,
    take: number,
  ): Promise<VisitRow[]> {
    return this.deps.db.lgxStopVisit.findMany({
      where,
      orderBy: { id: 'desc' },
      take,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
  }

  addContact(tx: Tx, data: Prisma.LgxContactAttemptUncheckedCreateInput) {
    return tx.lgxContactAttempt.create({ data });
  }

  contacts(visitId: string, tx?: Tx) {
    return (tx ?? this.deps.db).lgxContactAttempt.findMany({
      where: { visitId },
      orderBy: { at: 'asc' },
    });
  }

  /** Visit counts per status for many trips (live board). */
  async countsByTrip(tripIds: readonly string[]) {
    if (tripIds.length === 0) return [];
    return this.deps.db.lgxStopVisit.groupBy({
      by: ['tripId', 'status'],
      where: { tripId: { in: [...tripIds] } },
      _count: { _all: true },
    });
  }

  /** D-76 #63: visits that delivered in [gte, lt). */
  deliveredIn(gte: Date, lt: Date): Promise<{ id: string; warehouseId: string }[]> {
    return this.deps.db.lgxStopVisit.findMany({
      where: { status: 'DELIVERED', deliveredAt: { gte, lt } },
      select: { id: true, warehouseId: true },
    });
  }
}
