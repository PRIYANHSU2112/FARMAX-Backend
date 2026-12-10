import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

export type ReadingRow = Prisma.LgxTempReadingGetPayload<object>;

/** `logistics_temp_readings` (unique per logger + stage + reading time: a replay is a no-op). */
export class ReadingsRepository {
  constructor(private readonly deps: { db: Database }) {}

  /** Inserted row, or the existing one for the same logger + stage + time (replay). */
  async insert(
    tx: Tx,
    data: Prisma.LgxTempReadingUncheckedCreateInput,
  ): Promise<{ row: ReadingRow; created: boolean }> {
    const [row] = await tx.lgxTempReading.createManyAndReturn({
      data: [data],
      skipDuplicates: true,
    });
    if (row !== undefined) return { row, created: true };
    const existing = await tx.lgxTempReading.findUniqueOrThrow({
      where: {
        loggerSerial_stage_readAt: {
          loggerSerial: data.loggerSerial,
          stage: data.stage,
          readAt: data.readAt,
        },
      },
    });
    return { row: existing, created: false };
  }

  ofCustody(custodyId: string, tx?: Tx): Promise<ReadingRow[]> {
    return (tx ?? this.deps.db).lgxTempReading.findMany({
      where: { custodyId },
      orderBy: { readAt: 'asc' },
    });
  }

  /** D-75 W18.12: every reading of these custodies (pickup / drop) and farm visits, oldest first. */
  ofRefs(
    custodyIds: readonly string[],
    visitIds: readonly string[],
    take: number,
  ): Promise<ReadingRow[]> {
    if (custodyIds.length === 0 && visitIds.length === 0) return Promise.resolve([]);
    return this.deps.db.lgxTempReading.findMany({
      where: { OR: [{ custodyId: { in: [...custodyIds] } }, { visitId: { in: [...visitIds] } }] },
      orderBy: { readAt: 'asc' },
      take,
    });
  }

  ofVisit(visitId: string, tx?: Tx): Promise<ReadingRow[]> {
    return (tx ?? this.deps.db).lgxTempReading.findMany({
      where: { visitId },
      orderBy: { readAt: 'asc' },
    });
  }

  /** D-76 #63: per delivery visit, its readings and how many were excursions / incomplete. */
  visitStats(visitIds: readonly string[]) {
    if (visitIds.length === 0) return Promise.resolve([]);
    return this.deps.db.$queryRaw<{ visitId: string; readings: number; excursions: number; incomplete: number }[]>`
      SELECT r."visitId"::text AS "visitId", count(*)::int AS readings,
        count(*) FILTER (WHERE r."status" = 'EXCURSION')::int AS excursions,
        count(*) FILTER (WHERE r."status" = 'DATA_INCOMPLETE')::int AS incomplete
      FROM "logistics_temp_readings" r
      WHERE r."visitId" = ANY(${[...visitIds]}::uuid[])
      GROUP BY r."visitId"`;
  }
}
