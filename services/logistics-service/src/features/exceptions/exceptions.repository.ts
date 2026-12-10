import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

export type ExceptionRow = Prisma.LgxExceptionGetPayload<object>;
export interface ExceptionRef {
  type: string;
  refType: string;
  refId: string;
}

/** `logistics_exceptions`. Partial unique (SQL): one open exception per (type, refType, refId). */
export class ExceptionsRepository {
  constructor(private readonly deps: { db: Database }) {}

  /** The new row, or undefined when one is already open for this subject (no tx abort). */
  async createIfAbsent(
    tx: Tx,
    data: Prisma.LgxExceptionUncheckedCreateInput,
  ): Promise<ExceptionRow | undefined> {
    const [row] = await tx.lgxException.createManyAndReturn({ data: [data], skipDuplicates: true });
    return row;
  }

  /** D-75 W18.12: one type on one trip, newest first. */
  ofTrip(tripId: string, type: string, take: number): Promise<ExceptionRow[]> {
    return this.deps.db.lgxException.findMany({
      where: { tripId, type },
      orderBy: { raisedAt: 'desc' },
      take,
    });
  }

  findOpen(tx: Tx, ref: ExceptionRef): Promise<ExceptionRow> {
    return tx.lgxException.findFirstOrThrow({ where: { ...ref, status: { not: 'RESOLVED' } } });
  }

  async resolveOpen(
    tx: Tx,
    ref: ExceptionRef,
    by: string | null,
    resolution: string,
  ): Promise<void> {
    await tx.lgxException.updateMany({
      where: { ...ref, status: { not: 'RESOLVED' } },
      data: {
        status: 'RESOLVED',
        resolvedBy: by,
        resolvedAt: new Date(),
        resolution,
        version: { increment: 1 },
      },
    });
  }

  openOf(
    tx: Tx,
    refType: string,
    refIds: readonly string[],
    type?: string,
  ): Promise<ExceptionRow[]> {
    return tx.lgxException.findMany({
      where: {
        refType,
        refId: { in: [...refIds] },
        status: { not: 'RESOLVED' },
        ...(type === undefined ? {} : { type }),
      },
    });
  }

  list(
    where: Prisma.LgxExceptionWhereInput,
    cursor: string | undefined,
    take: number,
  ): Promise<ExceptionRow[]> {
    return this.deps.db.lgxException.findMany({
      where,
      orderBy: { id: 'desc' },
      take,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
  }

  find(id: string, tx?: Tx): Promise<ExceptionRow | null> {
    return (tx ?? this.deps.db).lgxException.findUnique({ where: { id } });
  }

  async update(
    tx: Tx,
    id: string,
    expectedVersion: number,
    data: Prisma.LgxExceptionUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await tx.lgxException.updateMany({
      where: { id, version: expectedVersion },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  }
}
