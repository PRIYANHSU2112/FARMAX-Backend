import type { Database } from './client.js';
import type { Prisma } from './generated/prisma/client.js';

/**
 * Interactive-transaction client. A service gets it from `runInTransaction` and passes it to other
 * features' services, whose repositories run their queries on it — so one action (e.g. suspend
 * user + revoke sessions + audit row) commits or rolls back as a unit.
 */
export type Tx = Prisma.TransactionClient;

export type RunInTransaction = <T>(work: (tx: Tx) => Promise<T>) => Promise<T>;

export const createTransactionRunner =
  (db: Database): RunInTransaction =>
  (work) =>
    db.$transaction(work, { maxWait: 5_000, timeout: 15_000 });

/**
 * Consistent read for search-service hydration (D-66 `search-docs`): ONE REPEATABLE READ, READ ONLY
 * transaction. Its FIRST query reads the DB clock, so every later query (Prisma `include` runs
 * several) sees the one snapshot taken at `asOf`. `asOf` is µs since epoch as a string: computed in
 * SQL because JS `Date` holds milliseconds only, and a string because BigInt is not JSON.
 */
export const readSnapshot = <T>(
  db: Database,
  work: (tx: Tx) => Promise<T>,
): Promise<{ asOf: string; result: T }> =>
  db.$transaction(
    async (tx) => {
      // Allowed only before the first query; it takes no snapshot itself.
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const [row] = await tx.$queryRaw<{ as_of: bigint }[]>`
        SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint AS as_of`;
      return { asOf: String(row?.as_of), result: await work(tx) };
    },
    { isolationLevel: 'RepeatableRead', maxWait: 5_000, timeout: 15_000 },
  );

/** Transaction-scoped Postgres advisory lock: serialises one kind of change across replicas. */
export const advisoryXactLock = async (tx: Tx, key: string): Promise<void> => {
  // $executeRaw: the function returns `void`, which $queryRaw cannot deserialize (Prisma 7).
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
};
