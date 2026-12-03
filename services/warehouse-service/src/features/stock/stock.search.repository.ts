import { readSnapshot } from '@farmx/database';
import type { SearchDocsPage, StockSearchDocV1 } from '@farmx/infra/search';
import type { Cradle } from '@fastify/awilix';

/** Ids and the paging cursor are `<warehouseId>:<variantId>`. */
export interface StockSearchDocsQuery {
  kind: 'stock';
  ids?: string[];
  after?: string;
  limit: number;
}

const split = (key: string) => {
  const [warehouseId = '', variantId = ''] = key.split(':');
  return { warehouseId, variantId };
};

/**
 * D-66 search-service hydration of stock totals (one row per warehouse × variant). One REPEATABLE
 * READ snapshot; `asOf` versions every doc. Deleted = summary row missing; zero stock stays.
 * Names are not sent: search-service reads them from product-service (no projection lag).
 */
export class StockSearchRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  async page(query: StockSearchDocsQuery): Promise<SearchDocsPage<StockSearchDocV1>> {
    const after = query.after === undefined ? null : split(query.after);
    const { asOf, result } = await readSnapshot(this.db, (tx) =>
      tx.wmsStockSummary.findMany({
        where:
          query.ids !== undefined
            ? { OR: query.ids.map(split) }
            : after === null
              ? {}
              : {
                  OR: [
                    { warehouseId: { gt: after.warehouseId } },
                    { warehouseId: after.warehouseId, variantId: { gt: after.variantId } },
                  ],
                },
        orderBy: [{ warehouseId: 'asc' }, { variantId: 'asc' }],
        ...(query.ids === undefined ? { take: query.limit + 1 } : {}),
      }),
    );
    const rows = query.ids === undefined ? result.slice(0, query.limit) : result;
    const key = (r: { warehouseId: string; variantId: string }) =>
      `${r.warehouseId}:${r.variantId}`;
    const present = new Set(rows.map(key));
    const last = rows.at(-1);
    return {
      asOf,
      docs: rows.map((r) => ({
        id: key(r),
        warehouseId: r.warehouseId,
        variantId: r.variantId,
        available: r.available,
        reserved: r.reserved,
        qcHold: r.qcHold,
        quarantined: r.quarantined,
        damaged: r.damaged,
        expired: r.expired,
        nearExpiry: r.nearExpiry,
        lastMovementAt: r.lastMovementAt?.toISOString() ?? null,
      })),
      deleted: (query.ids ?? []).filter((id) => !present.has(id)),
      nextAfter:
        query.ids === undefined && result.length > query.limit && last !== undefined
          ? key(last)
          : null,
    };
  }
}
