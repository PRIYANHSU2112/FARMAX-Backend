import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

export type FundAccountRow = Prisma.PaymentFundAccountGetPayload<object>;
export type PayoutRow = Prisma.PaymentPayoutGetPayload<object>;

/** `payment_fund_accounts` + `payment_payouts` (one payout per sourceRef, ever). */
export class PayoutsRepository {
  constructor(private readonly deps: { db: Database }) {}

  createFundAccount(data: Prisma.PaymentFundAccountUncheckedCreateInput): Promise<FundAccountRow> {
    return this.deps.db.paymentFundAccount.create({ data });
  }

  fundAccount(id: string): Promise<FundAccountRow | null> {
    return this.deps.db.paymentFundAccount.findUnique({ where: { id } });
  }

  async lockFundAccountByProvider(
    tx: Tx,
    by: { providerValidationId: string } | { providerFundAccountId: string },
  ): Promise<FundAccountRow | null> {
    const row = await tx.paymentFundAccount.findFirst({ where: by, select: { id: true } });
    if (row === null) return null;
    await tx.$queryRaw`SELECT 1 FROM "payment_fund_accounts" WHERE "id" = ${row.id}::uuid FOR UPDATE`;
    return tx.paymentFundAccount.findUnique({ where: { id: row.id } });
  }

  async updateFundAccount(
    tx: Tx | undefined,
    id: string,
    data: Prisma.PaymentFundAccountUncheckedUpdateInput,
  ): Promise<void> {
    await (tx ?? this.deps.db).paymentFundAccount.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  /** INSERT … ON CONFLICT (sourceRef) DO NOTHING, then the row (new or existing). */
  async createPayout(data: Prisma.PaymentPayoutCreateManyInput): Promise<PayoutRow> {
    await this.deps.db.paymentPayout.createMany({ data: [data], skipDuplicates: true });
    return this.deps.db.paymentPayout.findUniqueOrThrow({ where: { sourceRef: data.sourceRef } });
  }

  payout(id: string): Promise<PayoutRow | null> {
    return this.deps.db.paymentPayout.findUnique({ where: { id } });
  }

  async lockPayout(tx: Tx, id: string): Promise<PayoutRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "payment_payouts" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.paymentPayout.findUnique({ where: { id } });
  }

  byProvider(providerPayoutId: string): Promise<PayoutRow | null> {
    return this.deps.db.paymentPayout.findUnique({ where: { providerPayoutId } });
  }

  /** Claim a CREATED payout for a send attempt (false = someone else has it / not due). */
  async claimSend(id: string, retryAt: Date): Promise<boolean> {
    const { count } = await this.deps.db.paymentPayout.updateMany({
      where: {
        id,
        status: 'CREATED',
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }],
      },
      data: { attempts: { increment: 1 }, nextAttemptAt: retryAt },
    });
    return count === 1;
  }

  async updatePayout(
    tx: Tx | undefined,
    id: string,
    data: Prisma.PaymentPayoutUncheckedUpdateInput,
  ): Promise<void> {
    await (tx ?? this.deps.db).paymentPayout.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  dueSends(take: number): Promise<PayoutRow[]> {
    return this.deps.db.paymentPayout.findMany({
      where: {
        status: 'CREATED',
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }],
      },
      orderBy: { createdAt: 'asc' },
      take,
    });
  }

  /** QUEUED / PROCESSING untouched since `before` (missed webhooks → refetch). */
  stale(before: Date, take: number): Promise<PayoutRow[]> {
    return this.deps.db.paymentPayout.findMany({
      where: {
        status: { in: ['QUEUED', 'PROCESSING'] },
        updatedAt: { lt: before },
        providerPayoutId: { not: null },
      },
      orderBy: { updatedAt: 'asc' },
      take,
    });
  }
}
