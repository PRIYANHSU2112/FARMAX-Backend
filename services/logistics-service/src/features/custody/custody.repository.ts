import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

export type CustodyRow = Prisma.LgxCustodyGetPayload<object>;
export type CustodyStatus = CustodyRow['status'];
export type IssueRow = Prisma.LgxCustodyIssueGetPayload<object>;
type Kind = CustodyRow['kind'];

const LIVE: CustodyStatus[] = ['DRAFT', 'SUBMITTED', 'ACCEPTED'];

/**
 * `logistics_custody` + scans + issues. Partial unique (SQL): one live custody per
 * (trip, kind, stopRef) — creation never aborts the transaction (ON CONFLICT DO NOTHING).
 */
export class CustodyRepository {
  constructor(private readonly deps: { db: Database }) {}

  live(tripId: string, kind: Kind, stopRef: string, tx?: Tx): Promise<CustodyRow | null> {
    return (tx ?? this.deps.db).lgxCustody.findFirst({
      where: { tripId, kind, stopRef, status: { in: LIVE } },
    });
  }

  liveOfTrip(tx: Tx, tripId: string): Promise<CustodyRow[]> {
    return tx.lgxCustody.findMany({ where: { tripId, status: { in: LIVE } } });
  }

  /** The live custody, created as DRAFT when there is none (two first scans → one row). */
  async openOrGet(tx: Tx, data: Prisma.LgxCustodyUncheckedCreateInput): Promise<CustodyRow> {
    await tx.lgxCustody.createMany({ data: [data], skipDuplicates: true });
    const row = await this.live(data.tripId, data.kind, data.stopRef, tx);
    if (row === null) throw new Error('custody vanished');
    return row;
  }

  async lock(tx: Tx, id: string): Promise<CustodyRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "logistics_custody" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.lgxCustody.findUnique({ where: { id } });
  }

  /** D-75 W18.12: every custody of a trip (any status), for its readings. */
  async idsOfTrip(tripId: string): Promise<string[]> {
    const rows = await this.deps.db.lgxCustody.findMany({
      where: { tripId },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  find(id: string): Promise<CustodyRow | null> {
    return this.deps.db.lgxCustody.findUnique({ where: { id } });
  }

  /** Guarded change: `from` status (+ optional version); false = someone acted first. */
  async transition(
    tx: Tx,
    id: string,
    from: CustodyStatus[],
    expectedVersion: number | null,
    data: Prisma.LgxCustodyUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await tx.lgxCustody.updateMany({
      where: {
        id,
        status: { in: from },
        ...(expectedVersion === null ? {} : { version: expectedVersion }),
      },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  }

  scans(custodyId: string, tx?: Tx) {
    return (tx ?? this.deps.db).lgxCustodyScan.findMany({
      where: { custodyId },
      orderBy: { scannedAt: 'asc' },
    });
  }

  /** false = this box was already scanned (no tx abort). */
  async addScan(tx: Tx, row: Prisma.LgxCustodyScanUncheckedCreateInput): Promise<boolean> {
    return (await tx.lgxCustodyScan.createMany({ data: [row], skipDuplicates: true })).count === 1;
  }

  async removeScan(tx: Tx, custodyId: string, packageId: string): Promise<boolean> {
    return (await tx.lgxCustodyScan.deleteMany({ where: { custodyId, packageId } })).count === 1;
  }

  issues(custodyId: string, tx?: Tx): Promise<IssueRow[]> {
    return (tx ?? this.deps.db).lgxCustodyIssue.findMany({
      where: { custodyId },
      orderBy: { createdAt: 'asc' },
    });
  }

  addIssue(tx: Tx, data: Prisma.LgxCustodyIssueUncheckedCreateInput): Promise<IssueRow> {
    return tx.lgxCustodyIssue.create({ data });
  }

  async resolveIssue(
    tx: Tx,
    id: string,
    custodyId: string,
    data: Prisma.LgxCustodyIssueUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await tx.lgxCustodyIssue.updateMany({
      where: { id, custodyId, status: 'OPEN' },
      data: { ...data, status: 'RESOLVED' },
    });
    return count === 1;
  }

  list(
    where: Prisma.LgxCustodyWhereInput,
    cursor: string | undefined,
    take: number,
  ): Promise<CustodyRow[]> {
    return this.deps.db.lgxCustody.findMany({
      where,
      orderBy: { id: 'desc' },
      take,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
  }

  /** D-67 Phase 7: confirmed node drops per trip (statements pay per drop). */
  async acceptedDrops(tripIds: readonly string[]): Promise<Map<string, number>> {
    if (tripIds.length === 0) return new Map();
    const rows = await this.deps.db.lgxCustody.groupBy({
      by: ['tripId'],
      where: { tripId: { in: [...tripIds] }, kind: 'DROP', status: 'ACCEPTED' },
      _count: { _all: true },
    });
    return new Map(rows.map((x) => [x.tripId, x._count._all] as const));
  }
}
