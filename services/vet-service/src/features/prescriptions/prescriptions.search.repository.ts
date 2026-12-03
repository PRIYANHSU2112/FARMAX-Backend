import { readSnapshot } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

export interface RxSearchDocsQuery {
  kind: 'prescription';
  ids?: string[];
  after?: string;
  limit: number;
}

export interface RxSearchRow {
  id: string;
  rxNo: string | null;
  farmId: string;
  farmerUserId: string;
  vetId: string;
  issuedAt: Date | null;
  validTill: Date | null;
  status: string;
  drugs: string[];
}

/**
 * D-66 search-service hydration of prescriptions: one REPEATABLE READ snapshot (`asOf`). Only
 * ids, numbers, dates and product names leave: never diagnosis, notes, doses or flock data.
 */
export class PrescriptionsSearchRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  async read(
    query: RxSearchDocsQuery,
  ): Promise<{ asOf: string; rows: RxSearchRow[]; more: boolean }> {
    const { asOf, result } = await readSnapshot(this.db, async (tx) => {
      const rx = await tx.prescription.findMany({
        where:
          query.ids !== undefined
            ? { id: { in: query.ids } }
            : // Paging skips drafts (never issued).
              {
                status: { not: 'DRAFT' },
                ...(query.after === undefined ? {} : { id: { gt: query.after } }),
              },
        orderBy: { id: 'asc' },
        ...(query.ids === undefined ? { take: query.limit + 1 } : {}),
        select: {
          id: true,
          rxNo: true,
          farmId: true,
          farmerUserId: true,
          vetId: true,
          issuedAt: true,
          validTill: true,
          status: true,
        },
      });
      const items = await tx.rxItem.findMany({
        where: { rxId: { in: rx.map((r) => r.id) } },
        orderBy: [{ rxId: 'asc' }, { lineNo: 'asc' }],
        select: { rxId: true, productName: true },
      });
      return { rx, items };
    });
    const drugs = new Map<string, string[]>();
    for (const i of result.items) drugs.set(i.rxId, [...(drugs.get(i.rxId) ?? []), i.productName]);
    const more = query.ids === undefined && result.rx.length > query.limit;
    const rows = (more ? result.rx.slice(0, query.limit) : result.rx).map((r) => ({
      ...r,
      drugs: drugs.get(r.id) ?? [],
    }));
    return { asOf, rows, more };
  }
}
