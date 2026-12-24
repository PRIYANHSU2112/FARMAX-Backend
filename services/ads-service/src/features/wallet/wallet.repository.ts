import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, toPage, withPrismaErrors } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export interface WalletRow {
  advertiserId: string;
  cashPaise: bigint;
  bonusPaise: bigint;
  taxPaidPaise: bigint;
  closedAt: Date | null;
  version: number;
  updatedAt: Date;
}

const WALLET = {
  advertiserId: true,
  cashPaise: true,
  bonusPaise: true,
  taxPaidPaise: true,
  closedAt: true,
  version: true,
  updatedAt: true,
} as const;

const ENTRY = {
  id: true,
  kind: true,
  bucket: true,
  amountPaise: true,
  cashAfterPaise: true,
  bonusAfterPaise: true,
  taxPaise: true,
  bookingId: true,
  paymentId: true,
  invoiceId: true,
  adjustmentId: true,
  reason: true,
  createdBy: true,
  createdAt: true,
} as const;

export type EntryRow = Prisma.AdWalletEntryGetPayload<{ select: typeof ENTRY }>;

/** ad_wallets (one row per advertiser) + ad_wallet_entries (append-only, DB trigger). */
export class WalletRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** The advertiser's wallet, created empty on first use, locked FOR UPDATE. */
  async lock(tx: Tx, advertiserId: string): Promise<WalletRow> {
    await tx.$executeRaw`
      INSERT INTO "ad_wallets" ("advertiserId") VALUES (${advertiserId}::uuid)
      ON CONFLICT ("advertiserId") DO NOTHING`;
    const rows = await tx.$queryRaw<WalletRow[]>`
      SELECT "advertiserId", "cashPaise", "bonusPaise", "taxPaidPaise", "closedAt", "version", "updatedAt"
      FROM "ad_wallets" WHERE "advertiserId" = ${advertiserId}::uuid FOR UPDATE`;
    const row = rows[0];
    if (row === undefined) throw new Error('ad wallet vanished under lock');
    return row;
  }

  /** Entry keys already written (a replayed move is skipped, never applied twice). */
  async existingKeys(tx: Tx, keys: readonly string[]): Promise<Set<string>> {
    const rows = await tx.adWalletEntry.findMany({
      where: { entryKey: { in: [...keys] } },
      select: { entryKey: true },
    });
    return new Set(rows.map((r) => r.entryKey));
  }

  async write(
    tx: Tx,
    advertiserId: string,
    entries: Prisma.AdWalletEntryCreateManyInput[],
    balances: { cashPaise: bigint; bonusPaise: bigint; taxPaidPaise: bigint; closedAt?: Date },
  ): Promise<void> {
    await tx.adWalletEntry.createMany({ data: entries });
    await tx.adWallet.update({
      where: { advertiserId },
      data: { ...balances, version: { increment: 1 } },
    });
  }

  find(advertiserId: string): Promise<WalletRow | null> {
    return withPrismaErrors(() =>
      this.db.adWallet.findUnique({ where: { advertiserId }, select: WALLET }),
    );
  }

  async list(query: {
    cursor?: string;
    limit: number;
  }): Promise<Paginated<WalletRow & { id: string }>> {
    const rows = await withPrismaErrors(() =>
      this.db.adWallet.findMany({
        select: WALLET,
        orderBy: { advertiserId: 'desc' },
        take: query.limit + 1,
        ...(query.cursor === undefined ? {} : { cursor: { advertiserId: query.cursor }, skip: 1 }),
      }),
    );
    return toPage(
      rows.map((r) => ({ ...r, id: r.advertiserId })),
      query.limit,
    );
  }

  async ledger(
    advertiserId: string,
    query: { cursor?: string; limit: number },
  ): Promise<Paginated<EntryRow>> {
    const rows = await withPrismaErrors(() =>
      this.db.adWalletEntry.findMany({
        where: { advertiserId },
        select: ENTRY,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...cursorArgs(query),
      }),
    );
    return toPage(rows, query.limit);
  }

  /**
   * Float now (cash + bonus over all wallets) and the reconciliation gap: each wallet against the
   * balance after its last ledger entry (index advertiserId, createdAt, id), so 0 = in step.
   */
  async float() {
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<
        {
          wallets: number;
          cashPaise: bigint;
          bonusPaise: bigint;
          gapPaise: bigint;
          walletsOff: number;
        }[]
      >`
      SELECT count(*)::int AS "wallets", coalesce(sum(w."cashPaise"), 0)::bigint AS "cashPaise",
             coalesce(sum(w."bonusPaise"), 0)::bigint AS "bonusPaise",
             coalesce(sum(abs(w."cashPaise" - coalesce(e."cashAfterPaise", 0))
                        + abs(w."bonusPaise" - coalesce(e."bonusAfterPaise", 0))), 0)::bigint AS "gapPaise",
             (count(*) FILTER (WHERE w."cashPaise" <> coalesce(e."cashAfterPaise", 0)
                               OR w."bonusPaise" <> coalesce(e."bonusAfterPaise", 0)))::int AS "walletsOff"
      FROM "ad_wallets" w
      LEFT JOIN LATERAL (SELECT "cashAfterPaise", "bonusAfterPaise" FROM "ad_wallet_entries"
                         WHERE "advertiserId" = w."advertiserId"
                         ORDER BY "createdAt" DESC, "id" DESC LIMIT 1) e ON true`,
    );
    return rows[0] ?? { wallets: 0, cashPaise: 0n, bonusPaise: 0n, gapPaise: 0n, walletsOff: 0 };
  }

  /** Money moved in [from, to) per entry kind and bucket (index createdAt, advertiserId). */
  flows(from: Date, to: Date) {
    return withPrismaErrors(
      () => this.db.$queryRaw<
        { kind: string; bucket: string; amountPaise: bigint; entries: number }[]
      >`
      SELECT "kind"::text AS "kind", "bucket"::text AS "bucket",
             sum("amountPaise")::bigint AS "amountPaise", count(*)::int AS "entries"
      FROM "ad_wallet_entries" WHERE "createdAt" >= ${from} AND "createdAt" < ${to}
      GROUP BY 1, 2 ORDER BY 1, 2`,
    );
  }
}
