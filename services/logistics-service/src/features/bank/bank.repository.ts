import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

export type BankRow = Prisma.LgxBankAccountGetPayload<object>;

const INFLIGHT = ['VALIDATING', 'AWAITING_APPROVAL'];

/** `logistics_bank_accounts`: one ACTIVE and one change in flight per driver (partial uniques). */
export class BankRepository {
  constructor(private readonly deps: { db: Database }) {}

  active(driverId: string, tx?: Tx): Promise<BankRow | null> {
    return (tx ?? this.deps.db).lgxBankAccount.findFirst({ where: { driverId, status: 'ACTIVE' } });
  }

  inFlight(driverId: string): Promise<BankRow | null> {
    return this.deps.db.lgxBankAccount.findFirst({
      where: { driverId, status: { in: INFLIGHT } },
    });
  }

  /** Newest rows of a driver (the app shows the active one + the latest change). */
  latest(driverId: string, take: number): Promise<BankRow[]> {
    return this.deps.db.lgxBankAccount.findMany({
      where: { driverId },
      orderBy: { createdAt: 'desc' },
      take,
    });
  }

  create(tx: Tx, data: Prisma.LgxBankAccountUncheckedCreateInput): Promise<BankRow> {
    return tx.lgxBankAccount.create({ data });
  }

  find(id: string): Promise<BankRow | null> {
    return this.deps.db.lgxBankAccount.findUnique({ where: { id } });
  }

  async lock(tx: Tx, where: { id: string } | { fundAccountId: string }): Promise<BankRow | null> {
    const row = await tx.lgxBankAccount.findUnique({ where, select: { id: true } });
    if (row === null) return null;
    await tx.$queryRaw`SELECT 1 FROM "logistics_bank_accounts" WHERE "id" = ${row.id}::uuid FOR UPDATE`;
    return tx.lgxBankAccount.findUnique({ where: { id: row.id } });
  }

  async update(tx: Tx, id: string, data: Prisma.LgxBankAccountUncheckedUpdateInput) {
    await tx.lgxBankAccount.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  async replaceActive(tx: Tx, driverId: string): Promise<void> {
    await tx.lgxBankAccount.updateMany({
      where: { driverId, status: 'ACTIVE' },
      data: { status: 'REPLACED', version: { increment: 1 } },
    });
  }

  list(where: Prisma.LgxBankAccountWhereInput, cursor: string | undefined, take: number) {
    return this.deps.db.lgxBankAccount.findMany({
      where,
      orderBy: { id: 'desc' },
      take,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
  }

  passbooksDue(take: number) {
    return this.deps.db.lgxBankAccount.findMany({
      where: { passbookKey: { not: null }, passbookDeleteBy: { lte: new Date() } },
      select: { id: true, passbookKey: true },
      take,
    });
  }

  async clearPassbooks(ids: readonly string[]): Promise<void> {
    await this.deps.db.lgxBankAccount.updateMany({
      where: { id: { in: [...ids] } },
      data: { passbookKey: null, passbookDeleteBy: null },
    });
  }

  /** user.deleted.v1: passbooks go at the next housekeeping run. */
  async expirePassbooks(tx: Tx, driverId: string): Promise<void> {
    await tx.lgxBankAccount.updateMany({
      where: { driverId, passbookKey: { not: null } },
      data: { passbookDeleteBy: new Date() },
    });
  }
}
