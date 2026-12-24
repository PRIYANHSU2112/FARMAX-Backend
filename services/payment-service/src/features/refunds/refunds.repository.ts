import { FEED_ORDER, type FeedPosition, feedWhere } from '@farmx/common/feeds';
import type { SlaRow } from '@farmx/common/metrics';
import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, isUniqueViolation, toPage, withPrismaErrors } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { UnsettledRow, UnsettledTotal } from '../payments/index.js';
import type { RefundListQuery, RefundRow, RefundStatus } from './refunds.types.js';

/** Only place that touches `refunds`. Changes run under `lock` (or a SKIP LOCKED claim). */
export class RefundsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** D-84 accounting feed: refunds that reached the buyer, with how the money had come in. */
  async processed(after: FeedPosition, limit: number) {
    const rows = await this.db.refund.findMany({
      where: { AND: [feedWhere(after), { status: 'PROCESSED' }] },
      orderBy: FEED_ORDER,
      take: limit,
      select: {
        id: true,
        refundNo: true,
        paymentId: true,
        orderId: true,
        referenceId: true,
        referenceType: true,
        sourceRef: true,
        amountPaise: true,
        reason: true,
        providerRefundId: true,
        processedAt: true,
        updatedAt: true,
      },
    });
    const payments = new Map(
      (
        await this.db.payment.findMany({
          where: { id: { in: rows.map((r) => r.paymentId) } },
          select: {
            id: true,
            provider: true,
            purpose: true,
            userId: true,
            orderNo: true,
            paymentNo: true,
          },
        })
      ).map((p) => [p.id, p]),
    );
    return rows.map((r) => ({ ...r, payment: payments.get(r.paymentId) ?? null }));
  }

  /** D-84: paid back through the gateway and taken off no settlement yet, the longest waiting first. */
  unsettled(after: FeedPosition, limit: number, before = new Date()): Promise<UnsettledRow[]> {
    return this.db.$queryRaw<UnsettledRow[]>`
      SELECT r."id", r."refundNo" AS "no", p."orderNo", p."purpose", p."provider",
        r."providerRefundId" AS "entityId", p."method", r."amountPaise", r."processedAt" AS "at"
      FROM "refunds" r JOIN "payments" p ON p."id" = r."paymentId"
      WHERE r."settlementId" IS NULL AND r."status" = 'PROCESSED' AND r."providerRefundId" LIKE 'rfnd%'
        AND (r."processedAt", r."id") > (${after.at}, ${after.id}::uuid) AND r."processedAt" < ${before}
      ORDER BY r."processedAt", r."id" LIMIT ${limit}`;
  }

  async unsettledTotal(lateBefore: Date): Promise<UnsettledTotal> {
    const [r] = await this.db.$queryRaw<UnsettledTotal[]>`
      SELECT count(*)::int AS "count", COALESCE(sum("amountPaise"), 0)::bigint AS "amountPaise",
        min("processedAt") AS "oldestAt",
        (count(*) FILTER (WHERE "processedAt" < ${lateBefore}))::int AS "lateCount",
        COALESCE(sum("amountPaise") FILTER (WHERE "processedAt" < ${lateBefore}), 0)::bigint AS "latePaise"
      FROM "refunds"
      WHERE "settlementId" IS NULL AND "status" = 'PROCESSED' AND "providerRefundId" LIKE 'rfnd%'`;
    if (r === undefined) throw new Error('no totals');
    return r;
  }

  byProviderIds(tx: Tx, ids: readonly string[]) {
    return tx.refund.findMany({
      where: { providerRefundId: { in: [...ids] } },
      select: { id: true, providerRefundId: true, amountPaise: true },
    });
  }

  /** See `paymentsRepository.setSettlement`. */
  async setSettlement(tx: Tx, ids: readonly string[], settlementId: string, paid: boolean) {
    await (paid
      ? tx.$executeRaw`UPDATE "refunds" SET "settlementId" = ${settlementId}::uuid WHERE "id" = ANY(${[...ids]}::uuid[])`
      : tx.$executeRaw`UPDATE "refunds" SET "settlementId" = NULL WHERE "id" = ANY(${[...ids]}::uuid[]) AND "settlementId" = ${settlementId}::uuid`);
  }

  /** D-84: promised to customers and not with them yet (a failed one is still owed). */
  async owed(): Promise<{ count: number; amountPaise: bigint }> {
    const r = await this.db.refund.aggregate({
      where: { status: { notIn: ['PROCESSED', 'CLOSED'] } },
      _count: { _all: true },
      _sum: { amountPaise: true },
    });
    return { count: r._count._all, amountPaise: r._sum.amountPaise ?? 0n };
  }

  /** D-76 #74: refunds that waited for approval (entered = raised, decided = approved). */
  approvalSlaRows(gte: Date, lt: Date): Promise<SlaRow[]> {
    return withPrismaErrors(
      () => this.db.$queryRaw<SlaRow[]>`
      SELECT "createdAt" AS "enteredAt", "approvedAt" AS "decidedAt" FROM "refunds"
      WHERE "status" = 'PENDING_APPROVAL'
         OR ("createdAt" >= ${gte} AND "createdAt" < ${lt} AND "approvedBy" IS NOT NULL)`,
    );
  }

  /**
   * D-76 #74: refunds the gateway gave up on (entered = failed, decided = retried or closed).
   * shortcut: the decision time is updatedAt, which a later retry step moves by minutes; add a
   * resolvedAt column if this SLA is ever disputed.
   */
  failedSlaRows(gte: Date, lt: Date): Promise<SlaRow[]> {
    return withPrismaErrors(
      () => this.db.$queryRaw<SlaRow[]>`
      SELECT "failedAt" AS "enteredAt",
             CASE WHEN "status" = 'FAILED_FINAL' THEN NULL ELSE "updatedAt" END AS "decidedAt"
      FROM "refunds"
      WHERE "failedAt" IS NOT NULL
        AND ("status" = 'FAILED_FINAL' OR ("failedAt" >= ${gte} AND "failedAt" < ${lt}))`,
    );
  }

  async find(id: string, tx?: Tx): Promise<RefundRow | null> {
    return await withPrismaErrors(() => (tx ?? this.db).refund.findUnique({ where: { id } }));
  }

  async bySourceRef(sourceRef: string, tx?: Tx): Promise<RefundRow | null> {
    return await withPrismaErrors(() =>
      (tx ?? this.db).refund.findUnique({ where: { sourceRef } }),
    );
  }

  async byProviderRefundId(providerRefundId: string): Promise<RefundRow | null> {
    return await withPrismaErrors(() => this.db.refund.findUnique({ where: { providerRefundId } }));
  }

  /** Σ of refunds of a payment that still count against its captured amount. */
  async committedPaise(tx: Tx, paymentId: string): Promise<bigint> {
    const agg = await tx.refund.aggregate({
      where: { paymentId, status: { not: 'FAILED_FINAL' } },
      _sum: { amountPaise: true },
    });
    return agg._sum.amountPaise ?? 0n;
  }

  async create(tx: Tx, data: Prisma.RefundUncheckedCreateInput): Promise<RefundRow> {
    return await tx.refund.create({ data });
  }

  async lock(tx: Tx, id: string): Promise<RefundRow | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "refunds" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return rows.length === 0 ? null : this.find(id, tx);
  }

  async update(id: string, data: Prisma.RefundUncheckedUpdateInput, tx?: Tx): Promise<RefundRow> {
    try {
      return await (tx ?? this.db).refund.update({
        where: { id },
        data: { ...data, version: { increment: 1 } },
      });
    } catch (error) {
      if (isUniqueViolation(error))
        throw new Error('providerRefundId already linked to a refund', { cause: error });
      throw error;
    }
  }

  /**
   * Claims due refunds (APPROVED / RETRYING, nextRetryAt ≤ now): flips them to PROCESSING with
   * attempts + 1 in one statement, skipping rows another worker holds.
   */
  claimDue(limit: number): Promise<RefundRow[]> {
    return withPrismaErrors(
      () => this.db.$queryRaw<RefundRow[]>`
        UPDATE "refunds" SET "status" = 'PROCESSING', "attempts" = "attempts" + 1,
               "version" = "version" + 1, "updatedAt" = now()
        WHERE "id" IN (
          SELECT "id" FROM "refunds"
          WHERE "status" IN ('APPROVED', 'RETRYING')
            AND ("nextRetryAt" IS NULL OR "nextRetryAt" <= now())
          ORDER BY "nextRetryAt" NULLS FIRST, "createdAt"
          LIMIT ${limit} FOR UPDATE SKIP LOCKED)
        RETURNING *`,
    );
  }

  /** PROCESSING refunds that need a gateway look: accepted long ago, or claimed and abandoned. */
  stale(acceptedBefore: Date, claimedBefore: Date, limit: number): Promise<RefundRow[]> {
    return withPrismaErrors(
      () =>
        this.db.refund.findMany({
          where: {
            status: 'PROCESSING',
            OR: [
              { providerRefundId: { not: null }, initiatedAt: { lt: acceptedBefore } },
              { providerRefundId: null, updatedAt: { lt: claimedBefore } },
            ],
          },
          take: limit,
        }) as Promise<RefundRow[]>,
    );
  }

  forPayment(paymentId: string): Promise<RefundRow[]> {
    return withPrismaErrors(
      () =>
        this.db.refund.findMany({
          where: { paymentId },
          orderBy: { createdAt: 'asc' },
        }) as Promise<RefundRow[]>,
    );
  }

  /** Refunds created in a range per status (index: createdAt, status). */
  async stats(createdAt: {
    gte: Date;
    lt: Date;
  }): Promise<{ status: RefundStatus; count: number; amountPaise: number }[]> {
    const rows = await withPrismaErrors(() =>
      this.db.refund.groupBy({
        by: ['status'],
        where: { createdAt },
        _count: { _all: true },
        _sum: { amountPaise: true },
      }),
    );
    return rows.map((r) => ({
      status: r.status,
      count: r._count._all,
      amountPaise: Number(r._sum.amountPaise ?? 0n),
    }));
  }

  async list(query: RefundListQuery): Promise<Paginated<RefundRow>> {
    const rows = await withPrismaErrors(() =>
      this.db.refund.findMany({
        where: {
          ...(query.status === undefined ? {} : { status: query.status }),
          ...(query.orderId === undefined ? {} : { orderId: query.orderId }),
        },
        orderBy: { id: 'desc' },
        ...cursorArgs(query),
      }),
    );
    return toPage(rows as RefundRow[], query.limit);
  }
}
