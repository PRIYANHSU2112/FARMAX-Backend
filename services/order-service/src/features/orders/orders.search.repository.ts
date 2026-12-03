import { readSnapshot } from '@farmx/database';
import type { OrderSearchDocV1, SearchDocsPage } from '@farmx/infra/search';
import type { Cradle } from '@fastify/awilix';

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
}
