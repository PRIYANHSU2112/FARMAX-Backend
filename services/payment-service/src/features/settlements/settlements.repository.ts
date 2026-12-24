import { FEED_ORDER, type FeedPosition, feedWhere } from '@farmx/common/feeds';
import type { Tx } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type SettlementRow = Prisma.PaymentSettlementGetPayload<object>;
export type LineInput = Omit<Prisma.PaymentSettlementLineCreateManyInput, 'id' | 'settlementId'>;
export type SettlementInput = Omit<
  Prisma.PaymentSettlementUncheckedCreateInput,
  'id' | 'createdAt' | 'updatedAt' | 'lines'
>;

/** A line somebody must look at, with the bank transfer it is part of. */
export interface UnmatchedLine {
  id: string;
  settlementNo: string;
  settledAt: Date;
  entityId: string;
  type: string;
  grossPaise: bigint;
  expectedPaise: bigint | null;
  description: string | null;
  disputeId: string | null;
}

/** Only place that touches `payment_settlements` and `payment_settlement_lines`. */
export class SettlementsRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  /** D-84 accounting feed, in change order. */
  feed(after: FeedPosition, limit: number): Promise<SettlementRow[]> {
    return this.db.paymentSettlement.findMany({
      where: feedWhere(after),
      orderBy: FEED_ORDER,
      take: limit,
    });
  }

  find(id: string): Promise<SettlementRow | null> {
    return this.db.paymentSettlement.findUnique({ where: { id } });
  }

  byProviderId(tx: Tx, providerSettlementId: string): Promise<SettlementRow | null> {
    return tx.paymentSettlement.findUnique({ where: { providerSettlementId } });
  }

  lines(settlementId: string, after: string | undefined, limit: number) {
    return this.db.paymentSettlementLine.findMany({
      where: { settlementId, ...(after === undefined ? {} : { id: { gt: after } }) },
      orderBy: { id: 'asc' },
      take: limit,
    });
  }

  linesOf(tx: Tx, settlementId: string) {
    return tx.paymentSettlementLine.findMany({ where: { settlementId } });
  }

  /** The newest one we have, or an older one that was still on its way. */
  async pulledUntil(): Promise<Date | null> {
    const [r] = await this.db.$queryRaw<{ at: Date | null }[]>`
      SELECT LEAST(max("settledAt"), min("settledAt") FILTER (WHERE "status" = 'CREATED')) AS "at"
      FROM "payment_settlements" WHERE "provider" = 'RAZORPAY'`;
    return r?.at ?? null;
  }

  /** Settlements in the bank whose lines add up and are all known: nothing more to ask about them. */
  async finished(providerSettlementIds: readonly string[]): Promise<Set<string>> {
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      SELECT s."providerSettlementId" AS "id" FROM "payment_settlements" s
      WHERE s."providerSettlementId" = ANY(${[...providerSettlementIds]}::text[]) AND s."status" = 'PROCESSED'
        AND s."amountPaise" = s."paymentsPaise" + s."refundsPaise" + s."otherPaise" - s."feePaise" - s."taxPaise"
        AND NOT EXISTS (SELECT 1 FROM "payment_settlement_lines" l
          WHERE l."settlementId" = s."id" AND l."refId" IS NULL AND l."type" IN ('payment', 'refund'))`;
    return new Set(rows.map((r) => r.id));
  }

  /** What the gateway said it paid, for the ones we know. */
  async amounts(providerSettlementIds: readonly string[]): Promise<Map<string, number>> {
    const rows = await this.db.paymentSettlement.findMany({
      where: { providerSettlementId: { in: [...providerSettlementIds] } },
      select: { providerSettlementId: true, amountPaise: true },
    });
    return new Map(rows.map((r) => [r.providerSettlementId, Number(r.amountPaise)]));
  }

  /** Writes the settlement as the gateway reports it now, with all its lines. */
  async put(tx: Tx, input: SettlementInput, lines: readonly LineInput[]): Promise<SettlementRow> {
    const row = await tx.paymentSettlement.upsert({
      where: { providerSettlementId: input.providerSettlementId },
      create: input,
      update: input,
    });
    await tx.paymentSettlementLine.deleteMany({ where: { settlementId: row.id } });
    await tx.paymentSettlementLine.createMany({
      data: lines.map((l) => ({ ...l, settlementId: row.id })),
    });
    return row;
  }

  /** Reported by the gateway, not in the bank yet; booked = our payments less refunds inside them. */
  async onTheWay(): Promise<{ count: number; amountPaise: bigint; bookedPaise: bigint }> {
    const [r] = await this.db.$queryRaw<
      { count: number; amountPaise: bigint; bookedPaise: bigint }[]
    >`
      SELECT count(*)::int AS "count", COALESCE(sum(s."amountPaise"), 0)::bigint AS "amountPaise",
        COALESCE(sum((SELECT sum(l."expectedPaise") FROM "payment_settlement_lines" l
          WHERE l."settlementId" = s."id")), 0)::bigint AS "bookedPaise"
      FROM "payment_settlements" s WHERE s."status" = 'CREATED'`;
    return r ?? { count: 0, amountPaise: 0n, bookedPaise: 0n };
  }

  /** Unknown payments, disputes and amounts other than ours, newest first. */
  unmatched(limit: number): Promise<UnmatchedLine[]> {
    return this.db.$queryRaw<UnmatchedLine[]>`
      SELECT l."id", s."providerSettlementId" AS "settlementNo", s."settledAt", l."entityId", l."type",
        l."grossPaise", l."expectedPaise", l."description", l."disputeId"
      FROM "payment_settlement_lines" l JOIN "payment_settlements" s ON s."id" = l."settlementId"
      WHERE (l."refId" IS NULL OR l."expectedPaise" <> l."grossPaise") AND s."status" <> 'FAILED'
      ORDER BY s."settledAt" DESC, l."id" LIMIT ${limit}`;
  }

  /** Transfers the bank refused since a day. */
  failed(since: Date): Promise<SettlementRow[]> {
    return this.db.paymentSettlement.findMany({
      where: { status: 'FAILED', settledAt: { gte: since } },
      orderBy: { settledAt: 'desc' },
      take: 100,
    });
  }
}
