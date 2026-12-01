import type { Tx } from '@farmx/database';
import type { Database } from '@farmx/database/client';

export interface IdempotencyScope {
  userId: string;
  routeId: string;
  key: string;
}

const where = (s: IdempotencyScope) => ({
  userId_routeId_key: { userId: s.userId, routeId: s.routeId, key: s.key },
});

/** `vet_idempotency`: stored responses of idempotent writes (purged after 7 days). */
export class IdempotencyRepository {
  constructor(private readonly deps: { db: Database }) {}

  /** A COMMITTED key row (status > 0), else null. */
  async find(s: IdempotencyScope) {
    const row = await this.deps.db.vetIdempotency.findUnique({
      where: where(s),
      select: { requestHash: true, status: true, response: true },
    });
    return row !== null && row.status > 0 ? row : null;
  }

  async insert(tx: Tx, s: IdempotencyScope, requestHash: string): Promise<void> {
    await tx.vetIdempotency.create({
      data: { userId: s.userId, routeId: s.routeId, key: s.key, requestHash },
    });
  }

  async complete(tx: Tx, s: IdempotencyScope, status: number, response: object): Promise<void> {
    await tx.vetIdempotency.update({ where: where(s), data: { status, response } });
  }

  purge(before: Date, batch: number): Promise<number> {
    return this.deps.db.$executeRaw`
      DELETE FROM "vet_idempotency" WHERE ctid IN (
        SELECT ctid FROM "vet_idempotency" WHERE "createdAt" < ${before} LIMIT ${batch})`;
  }
}
