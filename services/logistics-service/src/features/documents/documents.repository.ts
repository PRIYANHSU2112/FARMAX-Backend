import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import type { StandingDoc } from './documents.rules.js';

export type OwnerType = 'DRIVER' | 'VEHICLE';
export type DocStatus = 'UNDER_REVIEW' | 'VERIFIED' | 'REJECTED' | 'EXPIRED' | 'SUPERSEDED';
export type DocumentRow = Prisma.LgxDocumentGetPayload<object>;
export type DocumentInsert = Omit<
  Prisma.LgxDocumentUncheckedCreateInput,
  'docType' | 'ownerType'
> & {
  docType: string;
  ownerType: OwnerType;
};

interface Owner {
  ownerType: OwnerType;
  ownerId: string;
}
const ownerWhere = (o: Owner) => ({ ownerType: o.ownerType, ownerId: o.ownerId });

/**
 * `logistics_documents`. Partial uniques (SQL): one UNDER_REVIEW and one VERIFIED row per
 * (ownerType, ownerId, docType), so a replacement supersedes the old row first.
 */
export class DocumentsRepository {
  constructor(private readonly deps: { db: Database }) {}

  find(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).lgxDocument.findUnique({ where: { id } });
  }

  insert(tx: Tx, data: DocumentInsert) {
    return tx.lgxDocument.create({ data: data as Prisma.LgxDocumentUncheckedCreateInput });
  }

  /** A new submission replaces the one still waiting for review. */
  async supersedePending(tx: Tx, o: Owner, docType: string): Promise<number> {
    const { count } = await tx.lgxDocument.updateMany({
      where: { ...ownerWhere(o), docType: docType as never, status: 'UNDER_REVIEW' },
      data: { status: 'SUPERSEDED', version: { increment: 1 } },
    });
    return count;
  }

  /** Approval: the old VERIFIED row steps aside (it stayed valid until now). */
  async supersedeVerified(tx: Tx, o: Owner, docType: string): Promise<void> {
    await tx.lgxDocument.updateMany({
      where: { ...ownerWhere(o), docType: docType as never, status: 'VERIFIED' },
      data: { status: 'SUPERSEDED', version: { increment: 1 } },
    });
  }

  /** Guarded state change (status + optimistic version): false = someone acted first. */
  async transition(
    tx: Tx,
    id: string,
    from: DocStatus,
    expectedVersion: number,
    data: Prisma.LgxDocumentUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await tx.lgxDocument.updateMany({
      where: { id, status: from, version: expectedVersion },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  }

  async standing(tx: Tx, o: Owner): Promise<StandingDoc[]> {
    return tx.lgxDocument.findMany({
      where: { ...ownerWhere(o), status: { in: ['VERIFIED', 'EXPIRED'] } },
      select: { docType: true, status: true, validUntil: true },
    }) as Promise<StandingDoc[]>;
  }

  /** The driver's screen: every row that still tells something (newest first). */
  ofOwners(owners: readonly Owner[]) {
    return this.deps.db.lgxDocument.findMany({
      where: {
        OR: owners.map(ownerWhere),
        status: { in: ['UNDER_REVIEW', 'VERIFIED', 'EXPIRED', 'REJECTED'] },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  list(where: Prisma.LgxDocumentWhereInput, cursor: string | undefined, take: number) {
    return this.deps.db.lgxDocument.findMany({
      where,
      orderBy: { id: 'desc' },
      take,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
  }

  /** VERIFIED rows with a valid-until in [from, to] (expiry job), keyset by id. */
  verifiedEnding(from: Date | null, to: Date, after: string | null, take: number) {
    return this.deps.db.lgxDocument.findMany({
      where: {
        status: 'VERIFIED',
        validUntil: { ...(from === null ? {} : { gte: from }), lte: to },
        ...(after === null ? {} : { id: { gt: after } }),
      },
      orderBy: { id: 'asc' },
      take,
    });
  }

  /** Owner moved to another home warehouse: the review scope follows. */
  async setWarehouse(tx: Tx, o: Owner, warehouseId: string | null): Promise<void> {
    await tx.lgxDocument.updateMany({
      where: { ...ownerWhere(o), NOT: { warehouseId } },
      data: { warehouseId },
    });
    if (warehouseId !== null)
      await tx.lgxDocument.updateMany({
        where: { ...ownerWhere(o), warehouseId: null },
        data: { warehouseId },
      });
  }

  async keysOf(tx: Tx, o: Owner): Promise<string[]> {
    const rows = await tx.lgxDocument.findMany({
      where: ownerWhere(o),
      select: { mediaKey: true },
    });
    return rows.map((r) => r.mediaKey);
  }

  async deleteOf(tx: Tx, o: Owner): Promise<number> {
    return (await tx.lgxDocument.deleteMany({ where: ownerWhere(o) })).count;
  }
}
