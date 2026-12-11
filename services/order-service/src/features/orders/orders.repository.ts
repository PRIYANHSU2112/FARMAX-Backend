import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, toPage, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type {
  Actor,
  AdminOrderQuery,
  ExceptionType,
  NoteRow,
  OrderLineRow,
  OrderListQuery,
  OrderRow,
  OrderStatus,
  OrderWithLines,
  RefundRequestRow,
  ShipmentStates,
  StatusEventRow,
  StatusField,
  GmvDay,
  SalesGroup,
  TopCustomerRow,
} from './orders.types.js';

/** Closed without a sale: never in GMV. */
const CLOSED_NO_SALE: OrderStatus[] = ['REJECTED', 'CANCELLED', 'FAILED'];

const TABS: Record<OrderListQuery['tab'], OrderStatus[]> = {
  active: ['PENDING_ADMIN_CONFIRMATION', 'CONFIRMED', 'IN_FULFILMENT', 'PARTIALLY_DELIVERED'],
  completed: ['DELIVERED', 'COMPLETED'],
  cancelled: ['REJECTED', 'CANCELLED', 'FAILED'],
};

const WITH_LINES = { lines: { orderBy: { lineNo: 'asc' } } } as const;

/**
 * GMV, the one definition (D-76): published unit price × (qty − cancelledQty), ex-GST, before offers
 * and coupons, of orders that are paid and not closed without a sale.
 */
const GMV = Prisma.sql`("itemSubtotal" - "cancelledGross")`;
const IN_GMV = Prisma.sql`"paidAt" IS NOT NULL AND "status" NOT IN ('REJECTED', 'CANCELLED', 'FAILED')`;
const IST_DAY = Prisma.sql`("placedAt" + interval '5 hours 30 minutes')::date`;

/**
 * Only place that touches `orders`, `order_lines`, `order_status_events`,
 * `order_refund_requests` and `order_sequences`. Every lifecycle change runs under `lock`
 * (SELECT … FOR UPDATE on the order row): payment events, stock events, jobs and buyer actions on
 * one order serialise, so exactly one transition wins.
 */
export class OrdersRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** ORD-yy-nnnnnnn from an atomic yearly counter (committed with the order). */
  async nextOrderNo(tx: Tx, now = new Date()): Promise<string> {
    const yy = now.getUTCFullYear() % 100;
    const rows = await tx.$queryRaw<{ last: number }[]>`
      INSERT INTO "order_sequences" ("kind", "year", "last") VALUES ('ORD', ${yy}, 1)
      ON CONFLICT ("kind", "year") DO UPDATE SET "last" = "order_sequences"."last" + 1
      RETURNING "last"`;
    const last = rows[0]?.last ?? 1;
    return `ORD-${String(yy).padStart(2, '0')}-${String(last).padStart(7, '0')}`;
  }

  async create(
    tx: Tx,
    order: Prisma.OrderUncheckedCreateInput,
    lines: Omit<Prisma.OrderLineUncheckedCreateInput, 'orderId'>[],
  ): Promise<void> {
    await tx.order.create({ data: { ...order, lines: { createMany: { data: lines } } } });
    // K1 (D-76): the stored lines against the stored trace. Same check as migration 20261231350000.
    await tx.$executeRaw`
      UPDATE "orders" o SET "priceVerified" = NOT EXISTS (
        SELECT 1 FROM "order_lines" l
        WHERE l."orderId" = o."id"
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(o."priceTrace"->'lines') = 'array' THEN o."priceTrace"->'lines' ELSE '[]'::jsonb END
            ) t
            WHERE t->>'variantId' = l."variantId"::text
              AND t->>'priceSource' IN ('LIST', 'TIER', 'MEMBER')
              AND (t->>'unitPrice')::numeric = l."unitPrice" * 100))
      WHERE o."id" = ${order.id}::uuid`;
  }

  async findByKey(key: string): Promise<OrderWithLines | null> {
    return await withPrismaErrors(() =>
      this.db.order.findUnique({ where: { idempotencyKey: key }, include: WITH_LINES }),
    );
  }

  async find(id: string, tx?: Tx): Promise<OrderWithLines | null> {
    return await withPrismaErrors(() =>
      (tx ?? this.db).order.findUnique({ where: { id }, include: WITH_LINES }),
    );
  }

  async lock(tx: Tx, id: string): Promise<OrderRow | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "orders" WHERE "id" = ${id}::uuid FOR UPDATE`;
    if (rows.length === 0) return null;
    return await tx.order.findUnique({ where: { id } });
  }

  /**
   * F1 projection. A new `stage` bumps the order version (it changes who may cancel); states
   * alone do not, so they never invalidate a staff edit in progress.
   */
  /** Shipment states of a set of orders (by primary key). */
  async shipmentStatesOf(ids: readonly string[]): Promise<Map<string, unknown>> {
    const rows = await withPrismaErrors(() =>
      this.db.order.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, shipmentStates: true },
      }),
    );
    return new Map(rows.map((r) => [r.id, r.shipmentStates]));
  }

  async setShipmentStates(
    tx: Tx,
    id: string,
    states: ShipmentStates,
    stage?: string,
  ): Promise<void> {
    await tx.order.update({
      where: { id },
      data: {
        shipmentStates: states as unknown as Prisma.InputJsonValue,
        ...(stage === undefined ? {} : { fulfilmentStage: stage, version: { increment: 1 } }),
      },
    });
  }

  async update(tx: Tx, id: string, data: Prisma.OrderUncheckedUpdateInput): Promise<OrderRow> {
    return await tx.order.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  async addEvents(
    tx: Tx,
    orderId: string,
    actor: Actor,
    changes: { field: StatusField; from: string | null; to: string }[],
    reason: { code?: string | null; note?: string | null } = {},
  ): Promise<void> {
    if (changes.length === 0) return;
    await tx.orderStatusEvent.createMany({
      data: changes.map((c) => ({
        orderId,
        field: c.field,
        fromValue: c.from,
        toValue: c.to,
        actorType: actor.type,
        actorId: actor.id,
        reasonCode: reason.code ?? null,
        note: reason.note?.slice(0, 500) ?? null,
      })),
    });
  }

  events(orderId: string): Promise<StatusEventRow[]> {
    return withPrismaErrors(() =>
      this.db.orderStatusEvent.findMany({
        where: { orderId },
        orderBy: [{ at: 'asc' }, { id: 'asc' }],
        select: {
          field: true,
          fromValue: true,
          toValue: true,
          actorType: true,
          actorId: true,
          reasonCode: true,
          note: true,
          at: true,
        },
      }),
    );
  }

  async listForUser(userId: string, query: OrderListQuery): Promise<Paginated<OrderWithLines>> {
    const statuses = TABS[query.tab];
    const rows = await withPrismaErrors(() =>
      this.db.order.findMany({
        where: { userId, status: { in: statuses } },
        orderBy: { id: 'desc' },
        include: WITH_LINES,
        ...cursorArgs(query),
      }),
    );
    return toPage(rows as OrderWithLines[], query.limit);
  }

  /** Orders per status (D-57 backfill check: warehouse read model vs order-service). */
  async countsByStatus(): Promise<Record<string, number>> {
    const rows = await withPrismaErrors(() =>
      this.db.order.groupBy({ by: ['status'], _count: { _all: true } }),
    );
    return Object.fromEntries(rows.map((r) => [r.status, r._count._all]));
  }

  statuses(ids: readonly string[]): Promise<{ id: string; status: string }[]> {
    return withPrismaErrors(() =>
      this.db.order.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, status: true },
      }),
    );
  }

  /** Open, unpaid orders whose window + grace has passed (timeout candidates). */
  unpaidDue(
    before: Date,
    limit: number,
  ): Promise<{ id: string; activePaymentId: string | null }[]> {
    return withPrismaErrors(() =>
      this.db.order.findMany({
        where: {
          status: 'PENDING_ADMIN_CONFIRMATION',
          paymentStatus: { in: ['PENDING', 'FAILED'] },
          paymentDueAt: { lt: before },
        },
        orderBy: { paymentDueAt: 'asc' },
        take: limit,
        select: { id: true, activePaymentId: true },
      }),
    );
  }

  /** Open orders whose placement did not finish (stock outcome unknown, or no payment yet). */
  async stuck(placedBefore: Date, limit: number): Promise<OrderWithLines[]> {
    return await withPrismaErrors(() =>
      this.db.order.findMany({
        where: {
          status: 'PENDING_ADMIN_CONFIRMATION',
          placedAt: { lt: placedBefore },
          OR: [
            { stockStatus: 'PENDING' },
            {
              stockStatus: { in: ['RESERVED', 'COMMITTED'] },
              activePaymentId: null,
              paymentDueAt: { gt: new Date() },
            },
          ],
        },
        orderBy: { placedAt: 'asc' },
        take: limit,
        include: WITH_LINES,
      }),
    );
  }

  // ── Admin reads ──

  async adminList(query: AdminOrderQuery): Promise<Paginated<OrderWithLines>> {
    const rows = await withPrismaErrors(() =>
      this.db.order.findMany({
        where: {
          ...(query.status === undefined ? {} : { status: query.status }),
          ...(query.paymentStatus === undefined ? {} : { paymentStatus: query.paymentStatus }),
          ...(query.stockStatus === undefined ? {} : { stockStatus: query.stockStatus }),
          ...(query.refundStatus === undefined ? {} : { refundStatus: query.refundStatus }),
          ...(query.orderNo === undefined
            ? {}
            : { orderNo: { startsWith: query.orderNo.toUpperCase() } }),
          ...(query.farmId === undefined ? {} : { farmId: query.farmId }),
          ...(query.userId === undefined ? {} : { userId: query.userId }),
          ...(query.priceVerified === undefined ? {} : { priceVerified: query.priceVerified }),
          ...(query.channel === undefined ? {} : { channel: query.channel }),
          ...(query.pharma === true
            ? {
                lines: {
                  some: {
                    OR: [
                      { rxRequired: true },
                      { categoryPath: { hasSome: query.pharmaCategoryIds ?? [] } },
                    ],
                  },
                },
              }
            : {}),
          ...(query.inGmv === true
            ? { paidAt: { not: null }, NOT: { status: { in: CLOSED_NO_SALE } } }
            : {}),
          ...(query.placedFrom === undefined && query.placedTo === undefined
            ? {}
            : {
                placedAt: {
                  ...(query.placedFrom === undefined ? {} : { gte: query.placedFrom }),
                  ...(query.placedTo === undefined ? {} : { lt: query.placedTo }),
                },
              }),
        },
        orderBy: { id: 'desc' },
        include: WITH_LINES,
        ...cursorArgs(query),
      }),
    );
    return toPage(rows as OrderWithLines[], query.limit);
  }

  /** Paid + stock committed, waiting for a decision: oldest payment first. */
  /**
   * D-76 #74: review SLA (clock time from payment) of paid orders placed in [gte, lt), and the
   * reviewable orders open now. Decided = confirmed, rejected or cancelled.
   */
  async reviewSlaCounts(gte: Date, lt: Date, slaMinutes: number, now: Date) {
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<
        {
          entered: number;
          inSla: number;
          missed: number;
          open: number;
          overdue: number;
          oldest: Date | null;
        }[]
      >`
      WITH c AS (
        SELECT "paidAt" + make_interval(mins => ${slaMinutes}::int) AS due,
               CASE WHEN "status" <> 'PENDING_ADMIN_CONFIRMATION'
                    THEN COALESCE("confirmedAt", "rejectedAt", "cancelledAt", "updatedAt") END AS decided
        FROM "orders"
        WHERE "placedAt" >= ${gte} AND "placedAt" < ${lt} AND "paidAt" IS NOT NULL
      ),
      o AS (
        SELECT count(*)::int AS open,
               (count(*) FILTER (
                 WHERE "paidAt" + make_interval(mins => ${slaMinutes}::int) < ${now}))::int AS overdue,
               min("paidAt") AS oldest
        FROM "orders"
        WHERE "status" = 'PENDING_ADMIN_CONFIRMATION' AND "paymentStatus" = 'PAID'
          AND "stockStatus" = 'COMMITTED'
      )
      SELECT (SELECT count(*) FROM c)::int AS entered,
             (SELECT count(*) FROM c WHERE decided <= due)::int AS "inSla",
             (SELECT count(*) FROM c WHERE COALESCE(decided, ${now}) > due)::int AS missed,
             o.open, o.overdue, o.oldest
      FROM o`,
    );
    return rows[0] ?? { entered: 0, inSla: 0, missed: 0, open: 0, overdue: 0, oldest: null };
  }

  async reviewQueue(limit: number): Promise<OrderWithLines[]> {
    return await withPrismaErrors(() =>
      this.db.order.findMany({
        where: {
          status: 'PENDING_ADMIN_CONFIRMATION',
          paymentStatus: 'PAID',
          stockStatus: 'COMMITTED',
        },
        orderBy: { paidAt: 'asc' },
        take: limit,
        include: WITH_LINES,
      }),
    );
  }

  /** Orders placed in a range per India day × status × payment method × paid (index-only scan). */
  async salesGroups({ gte, lt }: { gte: Date; lt: Date }): Promise<SalesGroup[]> {
    return await withPrismaErrors(
      () => this.db.$queryRaw<SalesGroup[]>`
        SELECT to_char(g."day", 'YYYY-MM-DD') AS "date", g."status"::text AS "status",
          g."method"::text AS "method", g."paid", g."orders", g."gmv"::text AS "gmv"
        FROM (
          SELECT ${IST_DAY} AS "day", "status", "paymentMethod" AS "method",
            "paidAt" IS NOT NULL AS "paid", COUNT(*)::int AS "orders", SUM(${GMV}) AS "gmv"
          FROM "orders"
          WHERE "placedAt" >= ${gte} AND "placedAt" < ${lt}
          GROUP BY 1, 2, 3, 4
        ) g
        ORDER BY 1, 2, 3, 4`,
    );
  }

  /** Farms with the most GMV in a range. */
  async topCustomers(
    { gte, lt }: { gte: Date; lt: Date },
    limit: number,
  ): Promise<TopCustomerRow[]> {
    return await withPrismaErrors(
      () => this.db.$queryRaw<TopCustomerRow[]>`
        SELECT "userId", "farmId", COUNT(*)::int AS "orders", SUM(${GMV})::text AS "gmv"
        FROM "orders"
        WHERE "placedAt" >= ${gte} AND "placedAt" < ${lt} AND ${IN_GMV}
        GROUP BY 1, 2
        ORDER BY SUM(${GMV}) DESC, 1, 2
        LIMIT ${limit}`,
    );
  }

  /**
   * D-76 metrics: GMV orders per India day × channel, with the K1 check counts. The order scan is
   * index-only; GMV of lines credited to an ad tap or a sales call (order_ad_lines, not reversed)
   * moves from the order's channel to AD_CLICK / SALES_CALL, while orders stay where they were placed.
   * Totals are always exact; the split catches up when ads sends the snapshot after a cancellation.
   */
  async gmvDays({ gte, lt }: { gte: Date; lt: Date }): Promise<GmvDay[]> {
    return await withPrismaErrors(
      () => this.db.$queryRaw<GmvDay[]>`
        WITH ad AS (
          SELECT ("placedAt" + interval '5 hours 30 minutes')::date AS "day", "channel",
            CASE "kind" WHEN 'LEAD' THEN 'SALES_CALL' ELSE 'AD_CLICK' END AS "to", SUM("gmv") AS "gmv"
          FROM "order_ad_lines"
          WHERE NOT "reversed" AND "placedAt" >= ${gte} AND "placedAt" < ${lt}
          GROUP BY 1, 2, 3
        )
        SELECT to_char("day", 'YYYY-MM-DD') AS "date", "channel",
          SUM("orders")::int AS "orders", SUM("gmv")::text AS "gmv",
          SUM("priceChecked")::int AS "priceChecked", SUM("priceOk")::int AS "priceOk"
        FROM (
          SELECT ${IST_DAY} AS "day", "channel"::text AS "channel", COUNT(*) AS "orders", SUM(${GMV}) AS "gmv",
            COUNT("priceVerified") AS "priceChecked", COUNT(*) FILTER (WHERE "priceVerified") AS "priceOk"
          FROM "orders"
          WHERE "placedAt" >= ${gte} AND "placedAt" < ${lt} AND ${IN_GMV}
          GROUP BY 1, 2
          UNION ALL SELECT "day", "channel", 0, -SUM("gmv"), 0, 0 FROM "ad" GROUP BY 1, 2
          UNION ALL SELECT "day", "to", 0, SUM("gmv"), 0, 0 FROM "ad" GROUP BY 1, 2
        ) "d"
        GROUP BY "day", "channel"
        ORDER BY 1, 2`,
    );
  }

  async stats(dayStart: Date, overdueBefore: Date) {
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<
        {
          awaitingPayment: number;
          awaitingReview: number;
          reviewOverdue: number;
          placedToday: number;
          confirmedToday: number;
          rejectedToday: number;
          cancelledToday: number;
          failedToday: number;
          ordersToday: number;
          gmvToday: string;
          refundActionRequired: number;
        }[]
      >`
        SELECT
          COUNT(*) FILTER (WHERE "status" = 'PENDING_ADMIN_CONFIRMATION' AND "paymentStatus" IN ('PENDING','FAILED'))::int AS "awaitingPayment",
          COUNT(*) FILTER (WHERE "status" = 'PENDING_ADMIN_CONFIRMATION' AND "paymentStatus" = 'PAID')::int AS "awaitingReview",
          COUNT(*) FILTER (WHERE "status" = 'PENDING_ADMIN_CONFIRMATION' AND "paymentStatus" = 'PAID' AND "paidAt" < ${overdueBefore})::int AS "reviewOverdue",
          COUNT(*) FILTER (WHERE "placedAt" >= ${dayStart})::int AS "placedToday",
          COUNT(*) FILTER (WHERE "confirmedAt" >= ${dayStart})::int AS "confirmedToday",
          COUNT(*) FILTER (WHERE "rejectedAt" >= ${dayStart})::int AS "rejectedToday",
          COUNT(*) FILTER (WHERE "cancelledAt" >= ${dayStart})::int AS "cancelledToday",
          COUNT(*) FILTER (WHERE "failedAt" >= ${dayStart})::int AS "failedToday",
          COUNT(*) FILTER (WHERE "placedAt" >= ${dayStart} AND ${IN_GMV})::int AS "ordersToday",
          COALESCE(SUM(${GMV}) FILTER (WHERE "placedAt" >= ${dayStart} AND ${IN_GMV}), 0)::text AS "gmvToday",
          COUNT(*) FILTER (WHERE "refundStatus" = 'ACTION_REQUIRED')::int AS "refundActionRequired"
        FROM "orders"
        WHERE "placedAt" >= ${dayStart} OR "status" = 'PENDING_ADMIN_CONFIRMATION' OR "refundStatus" = 'ACTION_REQUIRED'
           OR "confirmedAt" >= ${dayStart} OR "rejectedAt" >= ${dayStart} OR "cancelledAt" >= ${dayStart} OR "failedAt" >= ${dayStart}`,
    );
    return rows[0];
  }

  /** Recovery work queues (docs/oms §3A). */
  async exceptions(
    type: ExceptionType,
    staleBefore: Date,
    limit: number,
  ): Promise<OrderWithLines[]> {
    const where =
      type === 'refund_failed'
        ? { refundStatus: 'ACTION_REQUIRED' as const }
        : type === 'stock_release_pending'
          ? { stockStatus: 'RELEASE_REQUESTED' as const, updatedAt: { lt: staleBefore } }
          : type === 'amount_mismatch'
            ? { paymentException: { not: null }, status: 'PENDING_ADMIN_CONFIRMATION' as const }
            : {
                status: {
                  in: ['FAILED', 'CANCELLED', 'REJECTED'] as (
                    'FAILED' | 'CANCELLED' | 'REJECTED'
                  )[],
                },
                paymentStatus: 'PAID' as const,
                refundStatus: {
                  in: ['REQUESTED', 'IN_PROGRESS', 'ACTION_REQUIRED'] as (
                    'REQUESTED' | 'IN_PROGRESS' | 'ACTION_REQUIRED'
                  )[],
                },
              };
    return await withPrismaErrors(() =>
      this.db.order.findMany({
        where,
        orderBy: { updatedAt: 'asc' },
        take: limit,
        include: WITH_LINES,
      }),
    );
  }

  // ── Notes, cancellations ──

  async addNote(orderId: string, authorId: string, body: string): Promise<NoteRow> {
    return withPrismaErrors(() =>
      this.db.orderNote.create({
        data: { orderId, authorId, body },
        select: { id: true, authorId: true, body: true, createdAt: true },
      }),
    );
  }

  notes(orderId: string): Promise<NoteRow[]> {
    return withPrismaErrors(() =>
      this.db.orderNote.findMany({
        where: { orderId },
        orderBy: { createdAt: 'asc' },
        select: { id: true, authorId: true, body: true, createdAt: true },
      }),
    );
  }

  async createCancellation(
    tx: Tx,
    data: Prisma.OrderCancellationUncheckedCreateInput,
  ): Promise<void> {
    await tx.orderCancellation.create({ data });
  }

  cancellationByKey(key: string) {
    return withPrismaErrors(() =>
      this.db.orderCancellation.findUnique({
        where: { idempotencyKey: key },
        select: { orderId: true, requestHash: true, requestedBy: true },
      }),
    );
  }

  async cancelLines(
    tx: Tx,
    orderId: string,
    items: readonly { lineNo: number; qty: number }[],
  ): Promise<void> {
    for (const it of items)
      await tx.orderLine.update({
        where: { orderId_lineNo: { orderId, lineNo: it.lineNo } },
        data: { cancelledQty: { increment: it.qty } },
      });
    // GMV (D-76): recomputed from the lines, so it never drifts. The caller holds the order lock.
    await tx.$executeRaw`
      UPDATE "orders" SET "cancelledGross" = COALESCE((
        SELECT SUM("cancelledQty" * "unitPrice") FROM "order_lines" WHERE "orderId" = ${orderId}::uuid
      ), 0)
      WHERE "id" = ${orderId}::uuid`;
  }

  // ── Jobs ──

  /** Paid, committed, waiting longer than the SLA and not alerted yet. */
  overdueReviews(
    paidBefore: Date,
    limit: number,
  ): Promise<{ id: string; orderNo: string; paidAt: Date | null }[]> {
    return withPrismaErrors(() =>
      this.db.order.findMany({
        where: {
          status: 'PENDING_ADMIN_CONFIRMATION',
          paymentStatus: 'PAID',
          paidAt: { lt: paidBefore },
          reviewOverdueAt: null,
        },
        take: limit,
        select: { id: true, orderNo: true, paidAt: true },
      }),
    );
  }

  autoRejectCandidates(paidBefore: Date, limit: number): Promise<{ id: string }[]> {
    return withPrismaErrors(() =>
      this.db.order.findMany({
        where: {
          status: 'PENDING_ADMIN_CONFIRMATION',
          paymentStatus: 'PAID',
          paidAt: { lt: paidBefore },
        },
        take: limit,
        select: { id: true },
      }),
    );
  }

  staleReleases(before: Date, limit: number): Promise<OrderRow[]> {
    return withPrismaErrors(
      () =>
        this.db.order.findMany({
          where: { stockStatus: 'RELEASE_REQUESTED', updatedAt: { lt: before } },
          // Oldest first: each re-send bumps updatedAt, so a backlog rotates and none starves.
          orderBy: { updatedAt: 'asc' },
          take: limit,
        }) as Promise<OrderRow[]>,
    );
  }

  staleRefundRequests(before: Date, limit: number): Promise<RefundRequestRow[]> {
    return withPrismaErrors(
      () =>
        this.db.orderRefundRequest.findMany({
          where: { status: { in: ['REQUESTED', 'RETRY_REQUESTED'] }, updatedAt: { lt: before } },
          orderBy: { updatedAt: 'asc' },
          take: limit,
        }) as Promise<RefundRequestRow[]>,
    );
  }

  async lockRefundRequestById(tx: Tx, id: string): Promise<RefundRequestRow | null> {
    const rows = await tx.$queryRaw<{ sourceRef: string }[]>`
      SELECT "sourceRef" FROM "order_refund_requests" WHERE "id" = ${id}::uuid FOR UPDATE`;
    const ref = rows[0]?.sourceRef;
    return ref === undefined ? null : this.lockRefundRequest(tx, ref);
  }

  // ── Refund requests (decisions, lifecycle A) ──

  async createRefundRequest(
    tx: Tx,
    data: Prisma.OrderRefundRequestUncheckedCreateInput,
  ): Promise<void> {
    await tx.orderRefundRequest.create({ data });
  }

  async lockRefundRequest(tx: Tx, sourceRef: string): Promise<RefundRequestRow | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "order_refund_requests" WHERE "sourceRef" = ${sourceRef} FOR UPDATE`;
    if (rows.length === 0) return null;
    return await tx.orderRefundRequest.findUnique({ where: { sourceRef } });
  }

  async updateRefundRequest(
    tx: Tx,
    id: string,
    data: Prisma.OrderRefundRequestUncheckedUpdateInput,
  ): Promise<void> {
    await tx.orderRefundRequest.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  async refundRequests(orderId: string, tx?: Tx): Promise<RefundRequestRow[]> {
    return await withPrismaErrors(() =>
      (tx ?? this.db).orderRefundRequest.findMany({
        where: { orderId },
        orderBy: { createdAt: 'asc' },
      }),
    );
  }
}

export type { OrderLineRow };
