import type { Tx } from '@farmx/database';
import type { SearchMode } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';

export interface QueryLogRow {
  userId: string | null;
  callerType: 'ANON' | 'CUSTOMER' | 'STAFF';
  query: string;
  types: string[];
  mode: SearchMode;
  resultCount: number;
  tookMs: number;
  degraded: boolean;
  /** When the search ran (not when the batch was flushed). */
  createdAt: Date;
}

/** search_query_logs: analytics AND per-user history (D-66). */
export class SearchRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  async insertLogs(rows: readonly QueryLogRow[]): Promise<void> {
    if (rows.length === 0) return;
    // uuidv7 per row in buffer order: the id breaks ties between searches in the same millisecond.
    await this.db.searchQueryLog.createMany({
      data: rows.map((r) => ({ id: uuidv7(r.createdAt.getTime()), ...r })),
    });
  }

  /** The caller's latest distinct queries (newest first). */
  async recent(userId: string, limit: number): Promise<{ query: string; searchedAt: Date }[]> {
    const rows = await this.db.searchQueryLog.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 200,
      select: { query: true, createdAt: true },
    });
    const seen = new Set<string>();
    const out: { query: string; searchedAt: Date }[] = [];
    for (const r of rows) {
      if (seen.has(r.query)) continue;
      seen.add(r.query);
      out.push({ query: r.query, searchedAt: r.createdAt });
      if (out.length === limit) break;
    }
    return out;
  }

  /** Clear history / account deletion: rows stay for analytics without the user. */
  async forget(userId: string, client: Pick<Tx, 'searchQueryLog'> = this.db): Promise<number> {
    const res = await client.searchQueryLog.updateMany({
      where: { userId },
      data: { userId: null },
    });
    return res.count;
  }

  /** Retention: deletes rows older than `days`, 5,000 per statement (short locks). */
  async purgeOlderThan(days: number): Promise<number> {
    let total = 0;
    for (;;) {
      const n = await this.db.$executeRaw`
        DELETE FROM search_query_logs WHERE id IN (
          SELECT id FROM search_query_logs
          WHERE "createdAt" < now() - make_interval(days => ${days})
          LIMIT 5000)`;
      total += n;
      if (n < 5000) return total;
    }
  }

  /** Volume, zero-result rate, latency percentiles, degraded rate, top / zero-result queries. */
  async analytics(from: Date, to: Date) {
    const [totals, byMode, top, zero] = await Promise.all([
      this.db.$queryRaw<
        {
          searches: number;
          zeroResults: number;
          degraded: number;
          p50: number | null;
          p95: number | null;
        }[]
      >`
        SELECT count(*)::int AS searches,
          count(*) FILTER (WHERE "resultCount" = 0)::int AS "zeroResults",
          count(*) FILTER (WHERE degraded)::int AS degraded,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY "tookMs")::float AS p50,
          percentile_cont(0.95) WITHIN GROUP (ORDER BY "tookMs")::float AS p95
        FROM search_query_logs WHERE "createdAt" >= ${from} AND "createdAt" < ${to}`,
      this.db.$queryRaw<{ mode: SearchMode; n: number }[]>`
        SELECT mode, count(*)::int AS n FROM search_query_logs
        WHERE "createdAt" >= ${from} AND "createdAt" < ${to} GROUP BY mode`,
      this.db.$queryRaw<{ query: string; n: number }[]>`
        SELECT query, count(*)::int AS n FROM search_query_logs
        WHERE "createdAt" >= ${from} AND "createdAt" < ${to}
        GROUP BY query ORDER BY n DESC, query LIMIT 20`,
      this.db.$queryRaw<{ query: string; n: number }[]>`
        SELECT query, count(*)::int AS n FROM search_query_logs
        WHERE "createdAt" >= ${from} AND "createdAt" < ${to} AND "resultCount" = 0
        GROUP BY query ORDER BY n DESC, query LIMIT 20`,
    ]);
    return { totals: totals[0], byMode, top, zero };
  }
}
