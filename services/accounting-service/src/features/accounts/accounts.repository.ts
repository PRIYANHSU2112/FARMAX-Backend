import { type Tx, cursorArgs } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export interface AccountQuery {
  type?: string;
  active?: boolean;
  q?: string;
}
export interface PartyQuery {
  type?: string;
  active?: boolean;
  relatedParty?: boolean;
  q?: string;
  cursor?: string;
  limit: number;
}

/** Only place that touches acc_accounts and acc_parties (the ledger reads them to check lines). */
export class AccountsRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  accounts(q: AccountQuery) {
    return this.db.accAccount.findMany({
      where: {
        type: q.type as Prisma.EnumAccAccountTypeFilter['equals'],
        active: q.active,
        ...(q.q === undefined
          ? {}
          : {
              OR: [{ code: { startsWith: q.q } }, { name: { contains: q.q, mode: 'insensitive' } }],
            }),
      },
      orderBy: { code: 'asc' },
    });
  }

  /** Balance per account (debit − credit); income and expense count from `fyPeriod` only. */
  async balances(fyPeriod: string, accountId?: string, tx?: Tx): Promise<Map<string, number>> {
    const rows = await (tx ?? this.db).$queryRaw<{ id: string; balance: string }[]>`
      SELECT b."accountId" AS "id", SUM(b."debitPaise" - b."creditPaise")::text AS "balance"
      FROM "acc_balances" b JOIN "acc_accounts" a ON a."id" = b."accountId"
      WHERE (a."type" IN ('ASSET', 'LIABILITY', 'EQUITY') OR b."period" >= ${fyPeriod})
        ${accountId === undefined ? Prisma.empty : Prisma.sql`AND b."accountId" = ${accountId}::uuid`}
      GROUP BY b."accountId"`;
    return new Map(rows.map((r) => [r.id, Number(r.balance)]));
  }

  account(id: string) {
    return this.db.accAccount.findUnique({ where: { id } });
  }

  /** Movement per month, newest first (24 months). */
  accountMonths(id: string) {
    return this.db.accBalance.groupBy({
      by: ['period'],
      where: { accountId: id },
      _sum: { debitPaise: true, creditPaise: true },
      orderBy: { period: 'desc' },
      take: 24,
    });
  }

  async lockAccount(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "acc_accounts" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.accAccount.findUnique({ where: { id } });
  }

  createAccount(tx: Tx, data: Prisma.AccAccountCreateInput) {
    return tx.accAccount.create({ data });
  }

  updateAccount(tx: Tx, id: string, data: Prisma.AccAccountUpdateInput) {
    return tx.accAccount.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  // ── parties ──

  parties(q: PartyQuery) {
    return this.db.accParty.findMany({
      where: {
        type: q.type,
        active: q.active,
        relatedParty: q.relatedParty,
        ...(q.q === undefined
          ? {}
          : {
              OR: [
                { name: { contains: q.q, mode: 'insensitive' } },
                { gstin: { startsWith: q.q.toUpperCase() } },
              ],
            }),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    });
  }

  party(id: string) {
    return this.db.accParty.findUnique({ where: { id } });
  }

  /** What the party owes (positive) or is owed (negative), per account. */
  partyBalances(partyId: string) {
    return this.db.$queryRaw<
      {
        accountId: string;
        accountCode: string;
        accountName: string;
        debitPaise: string;
        creditPaise: string;
      }[]
    >`
      SELECT a."id" AS "accountId", a."code" AS "accountCode", a."name" AS "accountName",
             SUM(b."debitPaise")::text AS "debitPaise", SUM(b."creditPaise")::text AS "creditPaise"
      FROM "acc_party_balances" b JOIN "acc_accounts" a ON a."id" = b."accountId"
      WHERE b."partyId" = ${partyId}::uuid GROUP BY a."id" ORDER BY a."code"`;
  }

  async lockParty(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "acc_parties" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.accParty.findUnique({ where: { id } });
  }

  createParty(tx: Tx, data: Prisma.AccPartyCreateInput) {
    return tx.accParty.create({ data });
  }

  updateParty(tx: Tx, id: string, data: Prisma.AccPartyUpdateInput) {
    return tx.accParty.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }
}
