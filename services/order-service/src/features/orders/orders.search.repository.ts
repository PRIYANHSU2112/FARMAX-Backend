import { readSnapshot, withPrismaErrors } from '@farmx/database';
import type { OrderSearchDocV1, SearchDocsPage } from '@farmx/infra/search';
import type { Cradle } from '@fastify/awilix';

/** D-71 loyalty backfill page: `cursor` = "<placedAt ISO>|<id>" of the last row. */
export interface LoyaltyFactsQuery {
  placedFrom: string;
  cursor?: string;
  limit: number;
}

const toPaise = (d: { toFixed(n: number): string }): number =>
  Math.round(Number(d.toFixed(2)) * 100);

/** `?ids=` (≤ 100) or `?after=&limit=` (reindex paging). */
export interface OrderSearchDocsQuery {
  kind: 'order';
  ids?: string[];
  after?: string;
  limit: number;
}

/**
 * D-66 `GET /internal/orders/search-docs` (search-service hydration). One REPEATABLE READ snapshot;
 * `asOf` versions every doc. Orders are never deleted: only a missing id is reported as deleted.
 * No name, phone or street leaves this service: district + PIN of the delivery address only.
 */
export class OrdersSearchRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  async page(query: OrderSearchDocsQuery): Promise<SearchDocsPage<OrderSearchDocV1>> {
    const { asOf, result } = await readSnapshot(this.db, (tx) =>
      tx.order.findMany({
        where:
          query.ids !== undefined
            ? { id: { in: query.ids } }
            : query.after === undefined
              ? {}
              : { id: { gt: query.after } },
        orderBy: { id: 'asc' },
        ...(query.ids === undefined ? { take: query.limit + 1 } : {}),
        select: {
          id: true,
          orderNo: true,
          status: true,
          paymentStatus: true,
          userId: true,
          farmId: true,
          grandTotal: true,
          placedAt: true,
          deliveryAddress: true,
          lines: { select: { sku: true, name: true }, orderBy: { lineNo: 'asc' } },
        },
      }),
    );
    const rows = query.ids === undefined ? result.slice(0, query.limit) : result;
    const present = new Set(rows.map((o) => o.id));
    return {
      asOf,
      docs: rows.map((o) => {
        const address = (o.deliveryAddress ?? {}) as { district?: unknown; pinCode?: unknown };
        return {
          id: o.id,
          orderNo: o.orderNo,
          status: o.status,
          paymentStatus: o.paymentStatus,
          customerUserId: o.userId,
          farmId: o.farmId,
          grandTotal: o.grandTotal.toFixed(2),
          placedAt: o.placedAt.toISOString(),
          district: typeof address.district === 'string' ? address.district : null,
          pinCode: typeof address.pinCode === 'string' ? address.pinCode : null,
          lines: o.lines,
        };
      }),
      deleted: (query.ids ?? []).filter((id) => !present.has(id)),
      nextAfter:
        query.ids === undefined && result.length > query.limit ? (rows.at(-1)?.id ?? null) : null,
    };
  }

  /**
   * D-71 `GET /internal/orders/loyalty-facts` (wallet-service membership backfill): delivered /
   * completed orders placed from `placedFrom`, keyset on (placedAt, id), one REPEATABLE READ
   * snapshot, with every refund id so the wallet's refund table stays order-independent. Ids and
   * amounts only.
   */
  async loyaltyFacts(q: LoyaltyFactsQuery) {
    const [at, id] = q.cursor === undefined ? [] : q.cursor.split('|');
    const after =
      at === undefined || id === undefined
        ? {}
        : {
            OR: [{ placedAt: { gt: new Date(at) } }, { placedAt: new Date(at), id: { gt: id } }],
          };
    const { result } = await readSnapshot(this.db, async (tx) => {
      const orders = await tx.order.findMany({
        where: {
          placedAt: { gte: new Date(q.placedFrom) },
          status: { in: ['DELIVERED', 'COMPLETED'] },
          deliveredAt: { not: null },
          ...after,
        },
        orderBy: [{ placedAt: 'asc' }, { id: 'asc' }],
        take: q.limit + 1,
        select: {
          id: true,
          orderNo: true,
          userId: true,
          placedAt: true,
          deliveredAt: true,
          paidAmount: true,
          refundedAmount: true,
        },
      });
      const refunds = await tx.orderTransaction.findMany({
        where: { orderId: { in: orders.slice(0, q.limit).map((o) => o.id) }, kind: 'REFUND' },
        select: { id: true, orderId: true, refundId: true, amountPaise: true, occurredAt: true },
      });
      return { orders, refunds };
    });
    const rows = result.orders.slice(0, q.limit);
    const byOrder = new Map<string, typeof result.refunds>();
    for (const t of result.refunds) byOrder.set(t.orderId, [...(byOrder.get(t.orderId) ?? []), t]);
    const last = rows.at(-1);
    return {
      // deliveredAt is never null here (filtered in the query); the guard only narrows the type.
      facts: rows.flatMap(({ deliveredAt, ...o }) =>
        deliveredAt === null
          ? []
          : [
              {
                orderId: o.id,
                orderNo: o.orderNo,
                userId: o.userId,
                placedAt: o.placedAt.toISOString(),
                deliveredAt: deliveredAt.toISOString(),
                paidPaise: toPaise(o.paidAmount),
                refundedPaise: toPaise(o.refundedAmount),
                // Legacy rows without a refund id are keyed by the ledger row (they never re-arrive).
                refunds: (byOrder.get(o.id) ?? []).map((t) => ({
                  refundId: t.refundId ?? t.id,
                  amountPaise: Number(t.amountPaise),
                  at: t.occurredAt.toISOString(),
                })),
              },
            ],
      ),
      nextCursor:
        result.orders.length > q.limit && last !== undefined
          ? `${last.placedAt.toISOString()}|${last.id}`
          : null,
    };
  }

  /** D-71 referral eligibility: live or past orders (anything but FAILED / REJECTED / CANCELLED). */
  /** D-79 P10 vendor territory off-take: buyer farm + delivery district of up to 500 orders (no other PII). */
  async geo(
    ids: readonly string[],
  ): Promise<{ orderId: string; farmId: string; district: string | null }[]> {
    const rows = await this.db.order.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, farmId: true, deliveryAddress: true },
    });
    return rows.map((o) => {
      const d = (o.deliveryAddress ?? {}) as { district?: unknown };
      return {
        orderId: o.id,
        farmId: o.farmId,
        district:
          typeof d.district === 'string' && d.district.trim() !== ''
            ? d.district.trim().slice(0, 80)
            : null,
      };
    });
  }

  /** D-80 P8 trip costing: fee before discounts, what the buyer pays (before GST), checkout tier. */
  deliveryFees(
    ids: readonly string[],
  ): Promise<
    { orderId: string; tierCode: string | null; fullFeePaise: number; collectedPaise: number }[]
  > {
    return withPrismaErrors(
      () => this.db.$queryRaw<
        { orderId: string; tierCode: string | null; fullFeePaise: number; collectedPaise: number }[]
      >`
        SELECT "id" AS "orderId", "priceTrace"->'invoice'->'membership'->>'tierCode' AS "tierCode",
               ("freight" * 100)::int AS "fullFeePaise",
               (("freight" - "freightDiscount") * 100)::int AS "collectedPaise"
        FROM "orders" WHERE "id" = ANY(${[...ids]}::uuid[])`,
    );
  }

  async orderHistory(
    userId: string,
  ): Promise<{ openOrPastOrders: number; firstPlacedAt: string | null }> {
    const where = {
      userId,
      status: { notIn: ['FAILED' as const, 'REJECTED' as const, 'CANCELLED' as const] },
    };
    const [count, first] = await Promise.all([
      this.db.order.count({ where }),
      this.db.order.findFirst({ where, orderBy: { placedAt: 'asc' }, select: { placedAt: true } }),
    ]);
    return { openOrPastOrders: count, firstPlacedAt: first?.placedAt.toISOString() ?? null };
  }
}
