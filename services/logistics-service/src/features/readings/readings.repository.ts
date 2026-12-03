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

  ofVisit(visitId: string, tx?: Tx): Promise<ReadingRow[]> {
    return (tx ?? this.deps.db).lgxTempReading.findMany({
      where: { visitId },
      orderBy: { readAt: 'asc' },
    });
  }
}
