import { createHash } from 'node:crypto';

import { ValidationError } from '@farmx/common/errors';
import { type RunInTransaction, type Tx, isUniqueViolation } from '@farmx/database';

import type { IdempotencyRepository, IdempotencyScope } from './idempotency.repository.js';

/** One idempotent call: who, which route, which key, and the request it carries. */
export interface IdempotentCall extends IdempotencyScope {
  /** Params + body of the request (hashed; a reused key with another request → 422). */
  request: unknown;
}

export interface IdempotentResult<T> {
  status: number;
  body: T;
  /** True when the stored response of an earlier call was returned. */
  replayed: boolean;
}

/** Canonical JSON (object keys sorted, recursively) so the hash ignores key order. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * Generic Idempotency-Key store (D-63), scoped by user + route.
 * - A committed key → the stored response is replayed (same request) or 422 (different request).
 * - Otherwise the key row is inserted FIRST inside the work's own transaction. A parallel duplicate
 *   blocks on that key; when the first commits it fails with a unique violation and replays the
 *   committed response. If the first rolls back, the duplicate simply does the work.
 */
export class IdempotencyService {
  constructor(
    private readonly deps: {
      idempotencyRepository: IdempotencyRepository;
      runInTransaction: RunInTransaction;
    },
  ) {}

  async run<T>(
    call: IdempotentCall,
    status: number,
    work: (tx: Tx) => Promise<T>,
  ): Promise<IdempotentResult<T>> {
    const { idempotencyRepository: repo, runInTransaction } = this.deps;
    const requestHash = sha256(canonical(call.request));
    const prior = await repo.find(call);
    if (prior !== null) return this.replay<T>(prior, requestHash);
    try {
      const body = await runInTransaction(async (tx) => {
        await repo.insert(tx, call, requestHash);
        const result = await work(tx);
        await repo.complete(tx, call, status, JSON.parse(JSON.stringify(result ?? null)) as object);
        return result;
      });
      return { status, body, replayed: false };
    } catch (err) {
      if (isUniqueViolation(err)) {
        const committed = await repo.find(call);
        if (committed !== null) return this.replay<T>(committed, requestHash);
      }
      throw err;
    }
  }

  /** Housekeeping: drop keys older than `days` (one bounded batch). */
  purgeOlderThan(days: number, batch = 5_000): Promise<number> {
    return this.deps.idempotencyRepository.purge(new Date(Date.now() - days * 86_400_000), batch);
  }

  private replay<T>(
    row: { requestHash: string; status: number; response: unknown },
    requestHash: string,
  ): IdempotentResult<T> {
    if (row.requestHash !== requestHash)
      throw new ValidationError([
        {
          path: 'headers.idempotency-key',
          message: 'This Idempotency-Key was already used with a different request',
        },
      ]);
    return { status: row.status, body: row.response as T, replayed: true };
  }
}
