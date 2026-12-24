import type { FeedPosition } from '@farmx/common/feeds';
import type { Cradle } from '@fastify/awilix';

export interface WalletEntryRow {
  id: string;
  updatedAt: Date;
  journalNo: string;
  kind: string;
  userId: string;
  amountPaise: bigint;
  title: string;
}

/**
 * D-84: what accounting-service reads. Only the entries that have no payment behind them: top-ups,
 * wallet-paid orders and their refunds reach the books from payment-service, once.
 */
export class AccountingRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  entries({ at, id }: FeedPosition, limit: number): Promise<WalletEntryRow[]> {
    return this.deps.db.$queryRaw`
      SELECT j."id", j."createdAt" AS "updatedAt", j."journalNo", j."kind"::text AS "kind", j."userId",
        j."amountPaise", j."title"
      FROM "wallet_journals" j
      WHERE j."createdAt" >= ${at} AND (j."createdAt" > ${at} OR j."id" > ${id}::uuid)
        AND j."kind" IN ('POINTS_CONVERSION', 'ADJUSTMENT_CREDIT', 'ADJUSTMENT_DEBIT', 'REVERSAL')
      ORDER BY j."createdAt", j."id" LIMIT ${limit}`;
  }

  /** What all customers have in their wallets now, and the points they had at a moment. */
  async totals(at: Date): Promise<{ walletsPaise: bigint; points: bigint }> {
    const [row] = await this.deps.db.$queryRaw<{ walletsPaise: bigint; points: bigint }[]>`
      SELECT
        (SELECT COALESCE(SUM("balancePaise"), 0)::bigint FROM "wallet_accounts" WHERE "ownerType" = 'USER') AS "walletsPaise",
        (SELECT COALESCE(SUM("deltaPts"), 0)::bigint FROM "points_journals" WHERE "createdAt" < ${at}) AS "points"`;
    return row ?? { walletsPaise: 0n, points: 0n };
  }
}
