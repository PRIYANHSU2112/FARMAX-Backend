import { readSnapshot } from '@farmx/database';
import type { SearchDocsPage, WarehouseSearchDocV1 } from '@farmx/infra/search';
import type { Cradle } from '@fastify/awilix';

export interface WarehouseSearchDocsQuery {
  kind: 'warehouse';
  ids?: string[];
  after?: string;
  limit: number;
}

/**
 * D-66 search-service hydration of the warehouse master. One REPEATABLE READ snapshot; `asOf`
 * versions every doc. Deleted = soft-deleted (discarded SETUP drafts) or missing; every status
 * stays searchable for staff with `warehouse.view`.
 */
export class WarehousesSearchRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  async page(query: WarehouseSearchDocsQuery): Promise<SearchDocsPage<WarehouseSearchDocV1>> {
    const { asOf, result } = await readSnapshot(this.db, (tx) =>
      tx.wmsWarehouse.findMany({
        where:
          query.ids !== undefined
            ? { id: { in: query.ids } }
            : {
                deletedAt: null,
                ...(query.after === undefined ? {} : { id: { gt: query.after } }),
              },
        orderBy: { id: 'asc' },
        ...(query.ids === undefined ? { take: query.limit + 1 } : {}),
        select: {
          id: true,
          code: true,
          name: true,
          type: true,
          status: true,
          city: true,
          district: true,
          stateCode: true,
          pinCode: true,
          deletedAt: true,
        },
      }),
    );
    const rows = query.ids === undefined ? result.slice(0, query.limit) : result;
    const live = rows.filter((w) => w.deletedAt === null);
    const present = new Set(live.map((w) => w.id));
    return {
      asOf,
      docs: live.map((w) => ({
        id: w.id,
        code: w.code,
        name: w.name,
        type: w.type,
        status: w.status,
        city: w.city,
        district: w.district,
        stateCode: w.stateCode,
        pinCode: w.pinCode,
      })),
      deleted: (query.ids ?? []).filter((id) => !present.has(id)),
      nextAfter:
        query.ids === undefined && result.length > query.limit ? (rows.at(-1)?.id ?? null) : null,
    };
  }
}
