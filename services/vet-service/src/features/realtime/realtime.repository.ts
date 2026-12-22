import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

export type OutboxRow = NonNullable<Awaited<ReturnType<RealtimeRepository['claim']>>[number]>;

/** `vet_outbox`: the transactional realtime outbox. */
export class RealtimeRepository {
  constructor(private readonly deps: { db: Database }) {}

  insert(tx: Tx, target: 'REALTIME' | 'OFFLINE_PUSH', payload: Prisma.InputJsonValue) {
    return tx.vetOutbox.create({ data: { target, payload }, select: { id: true } });
  }

  insertMany(
    tx: Tx,
    rows: { target: 'REALTIME' | 'OFFLINE_PUSH'; payload: Prisma.InputJsonValue }[],
  ) {
    return rows.length === 0
      ? Promise.resolve({ count: 0 })
      : tx.vetOutbox.createMany({ data: rows });
  }

  /**
   * Claim due rows in id order (UUIDv7 ≈ commit order) with FOR UPDATE SKIP LOCKED, so several
   * relays (replicas) never send the same row at the same time.
   */
  async claim(tx: Tx, limit: number) {
    const ids = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "vet_outbox"
      WHERE "publishedAt" IS NULL AND "nextAttemptAt" <= now()
      ORDER BY "id" LIMIT ${limit} FOR UPDATE SKIP LOCKED`;
    if (ids.length === 0) return [];
    return tx.vetOutbox.findMany({
      where: { id: { in: ids.map((r) => r.id) } },
      orderBy: { id: 'asc' },
      select: { id: true, target: true, payload: true, attempts: true },
    });
  }

  markPublished(tx: Tx, ids: readonly string[]) {
    return tx.vetOutbox.updateMany({
      where: { id: { in: [...ids] } },
      data: { publishedAt: new Date() },
    });
  }

  markFailed(tx: Tx, id: string, attempts: number, error: string) {
    const backoffMs = Math.min(60_000, 500 * 2 ** Math.min(attempts, 7));
    return tx.vetOutbox.update({
      where: { id },
      data: {
        attempts,
        lastError: error.slice(0, 300),
        nextAttemptAt: new Date(Date.now() + backoffMs),
      },
    });
  }

  /** Rows waiting for the relay, capped at 10 000 so a backlog never makes the scrape slow. */
  async countUnpublished(): Promise<number> {
    const [row] = await this.deps.db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM (
        SELECT 1 FROM "vet_outbox" WHERE "publishedAt" IS NULL LIMIT 10000) t`;
    return Number(row?.n ?? 0);
  }

  /** Housekeeping: published rows older than `before` (one bounded batch). */
  async purge(before: Date, batch: number): Promise<number> {
    return this.deps.db.$executeRaw`
      DELETE FROM "vet_outbox" WHERE "id" IN (
        SELECT "id" FROM "vet_outbox" WHERE "publishedAt" < ${before} LIMIT ${batch})`;
  }
}
