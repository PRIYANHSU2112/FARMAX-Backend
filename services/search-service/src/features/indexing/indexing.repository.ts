import type { Tx } from '@farmx/database';
import type { Prisma, SearchTaskStatus, SearchTaskType } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';

/** Task types fed by owner entities (REINDEX rows are managed separately). */
export type EntityTaskType = Exclude<SearchTaskType, 'REINDEX'>;

/** Attempts are counted at claim; the 8th failed (or crashed) attempt is the last. */
export const MAX_ATTEMPTS = 8;

type Raw = Pick<Tx, '$executeRaw' | '$queryRaw'>;

export interface ClaimedTask {
  id: string;
  type: SearchTaskType;
  entityId: string;
  attempts: number;
  startedAt: Date | null;
  progress: Prisma.JsonValue;
}

export interface TaskRow {
  id: string;
  type: SearchTaskType;
  entityId: string;
  status: SearchTaskStatus;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: Date;
  updatedAt: Date;
}

/**
 * search_index_tasks (D-66). Raw SQL because the claim needs FOR UPDATE SKIP LOCKED and every
 * update is fenced: `status = 'RUNNING' AND "leaseToken" = <batch token>`.
 */
export class IndexingRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /**
   * Event → task. A new event never takes a RUNNING task away from its worker (only `generation`
   * moves); any other row becomes PENDING now with attempts reset (revives FAILED / backoff).
   * Sorted and de-duplicated: concurrent batches lock rows in one order, and ON CONFLICT may not
   * touch a row twice in one statement.
   */
  async enqueue(type: EntityTaskType, entityIds: readonly string[], client: Raw = this.db) {
    const keys = [...new Set(entityIds)].sort();
    if (keys.length === 0) return;
    const ids = keys.map(() => uuidv7());
    await client.$executeRaw`
      INSERT INTO search_index_tasks (id, type, "entityId", "updatedAt")
      SELECT u.id, ${type}::"SearchTaskType", u.e, now()
      FROM unnest(${ids}::uuid[], ${keys}::varchar[]) AS u(id, e)
      ON CONFLICT (type, "entityId") DO UPDATE SET
        generation = search_index_tasks.generation + 1,
        status = CASE WHEN search_index_tasks.status = 'RUNNING'
                 THEN 'RUNNING'::"SearchTaskStatus" ELSE 'PENDING'::"SearchTaskStatus" END,
        attempts = CASE WHEN search_index_tasks.status = 'RUNNING'
                   THEN search_index_tasks.attempts ELSE 0 END,
        "nextAttemptAt" = CASE WHEN search_index_tasks.status = 'RUNNING'
                          THEN search_index_tasks."nextAttemptAt" ELSE now() END,
        "updatedAt" = now()`;
  }

  /**
   * Queue a full reindex of one alias. Only an absent, DONE or FAILED task is (re)queued; a PENDING
   * or RUNNING one answers `false` (the caller says 409), so a second click never runs it twice.
   */
  async requestReindex(alias: string, client: Raw = this.db): Promise<boolean> {
    const rows = await client.$queryRaw<{ id: string }[]>`
      INSERT INTO search_index_tasks (id, type, "entityId", "updatedAt")
      VALUES (${uuidv7()}::uuid, 'REINDEX', ${alias}, now())
      ON CONFLICT (type, "entityId") DO UPDATE SET
        status = 'PENDING', generation = search_index_tasks.generation + 1, attempts = 0,
        "nextAttemptAt" = now(), "lastError" = NULL, "startedAt" = NULL, progress = NULL,
        "updatedAt" = now()
      WHERE search_index_tasks.status IN ('DONE', 'FAILED')
      RETURNING id`;
    return rows.length > 0;
  }

  /** A task whose worker died 8 times (lease expired each time) stops being claimed. */
  async failCrashLoops(): Promise<number> {
    const message = `Stopped mid-task ${MAX_ATTEMPTS} times (worker crash or timeout)`;
    return this.db.$executeRaw`
      UPDATE search_index_tasks SET status = 'FAILED', "leaseToken" = NULL, "leaseUntil" = NULL,
        "lastError" = ${message}, "updatedAt" = now()
      WHERE status = 'RUNNING' AND "leaseUntil" < now() AND attempts >= ${MAX_ATTEMPTS}`;
  }

  /**
   * Claim up to `limit` due entity tasks under one lease token (2 minutes). Expired RUNNING rows
   * (crashed worker) are claimed again; attempts are counted here, not on failure.
   */
  claim(token: string, limit: number): Promise<ClaimedTask[]> {
    return this.db.$queryRaw<ClaimedTask[]>`
      WITH due AS (
        SELECT id FROM search_index_tasks
        WHERE type <> 'REINDEX'
          AND ((status = 'PENDING' AND "nextAttemptAt" <= now())
            OR (status = 'RUNNING' AND "leaseUntil" < now() AND attempts < ${MAX_ATTEMPTS}))
        ORDER BY "nextAttemptAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE search_index_tasks t SET
        status = 'RUNNING', "claimedGeneration" = t.generation, attempts = t.attempts + 1,
        "leaseToken" = ${token}::uuid, "leaseUntil" = now() + interval '2 minutes',
        "updatedAt" = now()
      FROM due WHERE t.id = due.id
      RETURNING t.id, t.type, t."entityId", t.attempts, t."startedAt", t.progress`;
  }

  /** The REINDEX loop's own claim: one task at a time, never mixed into entity batches. */
  async claimReindex(token: string): Promise<ClaimedTask | null> {
    const rows = await this.db.$queryRaw<ClaimedTask[]>`
      WITH due AS (
        SELECT id FROM search_index_tasks
        WHERE type = 'REINDEX'
          AND ((status = 'PENDING' AND "nextAttemptAt" <= now())
            OR (status = 'RUNNING' AND "leaseUntil" < now() AND attempts < ${MAX_ATTEMPTS}))
        ORDER BY "nextAttemptAt"
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE search_index_tasks t SET
        status = 'RUNNING', "claimedGeneration" = t.generation, attempts = t.attempts + 1,
        "leaseToken" = ${token}::uuid, "leaseUntil" = now() + interval '2 minutes',
        "updatedAt" = now()
      FROM due WHERE t.id = due.id
      RETURNING t.id, t.type, t."entityId", t.attempts, t."startedAt", t.progress`;
    return rows[0] ?? null;
  }

  /**
   * Heartbeat AND fence (one query): extends the lease of the rows still held by `token` and
   * returns them. A lost row is simply not returned; the caller drops just that one.
   */
  async renew(ids: readonly string[], token: string): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      UPDATE search_index_tasks SET "leaseUntil" = now() + interval '2 minutes'
      WHERE id = ANY(${[...ids]}::uuid[]) AND status = 'RUNNING' AND "leaseToken" = ${token}::uuid
      RETURNING id`;
    return new Set(rows.map((r) => r.id));
  }

  /** Success: DONE when no event arrived meanwhile, else PENDING now (re-read the newer state). */
  async finishOk(ids: readonly string[], token: string): Promise<void> {
    if (ids.length === 0) return;
    await this.db.$executeRaw`
      UPDATE search_index_tasks SET
        status = CASE WHEN generation = "claimedGeneration"
                 THEN 'DONE'::"SearchTaskStatus" ELSE 'PENDING'::"SearchTaskStatus" END,
        attempts = 0, "nextAttemptAt" = now(), "lastError" = NULL,
        "leaseToken" = NULL, "leaseUntil" = NULL, "updatedAt" = now()
      WHERE id = ANY(${[...ids]}::uuid[]) AND status = 'RUNNING' AND "leaseToken" = ${token}::uuid`;
  }

  /** Failure: backoff 30 s · 2^(n−1) capped at 1 h; FAILED after the 8th attempt. */
  async finishFailed(ids: readonly string[], token: string, error: string): Promise<void> {
    if (ids.length === 0) return;
    await this.db.$executeRaw`
      UPDATE search_index_tasks SET
        status = CASE WHEN attempts >= ${MAX_ATTEMPTS}
                 THEN 'FAILED'::"SearchTaskStatus" ELSE 'PENDING'::"SearchTaskStatus" END,
        "nextAttemptAt" = now()
          + LEAST(30 * power(2, GREATEST(attempts - 1, 0)), 3600) * interval '1 second',
        "lastError" = ${error.slice(0, 500)},
        "leaseToken" = NULL, "leaseUntil" = NULL, "updatedAt" = now()
      WHERE id = ANY(${[...ids]}::uuid[]) AND status = 'RUNNING' AND "leaseToken" = ${token}::uuid`;
  }

  /** REINDEX progress (fenced). Returns the run's start, or null when the lease was lost. */
  async saveProgress(id: string, token: string, progress: object): Promise<Date | null> {
    const rows = await this.db.$queryRaw<{ startedAt: Date }[]>`
      UPDATE search_index_tasks SET progress = ${JSON.stringify(progress)}::jsonb,
        "startedAt" = COALESCE("startedAt", now()), "leaseUntil" = now() + interval '2 minutes'
      WHERE id = ${id}::uuid AND status = 'RUNNING' AND "leaseToken" = ${token}::uuid
      RETURNING "startedAt"`;
    return rows[0]?.startedAt ?? null;
  }

  /**
   * Reindex catch-up after the alias swap: every task of `type` touched since the run started is
   * queued again (the new index may hold an older copy of what changed meanwhile).
   */
  async requeueSince(type: EntityTaskType, since: Date): Promise<number> {
    return this.db.$executeRaw`
      UPDATE search_index_tasks SET generation = generation + 1,
        status = CASE WHEN status = 'RUNNING'
                 THEN 'RUNNING'::"SearchTaskStatus" ELSE 'PENDING'::"SearchTaskStatus" END,
        attempts = CASE WHEN status = 'RUNNING' THEN attempts ELSE 0 END,
        "nextAttemptAt" = CASE WHEN status = 'RUNNING' THEN "nextAttemptAt" ELSE now() END,
        "updatedAt" = now()
      WHERE type = ${type}::"SearchTaskType" AND "updatedAt" >= ${since}`;
  }

  /** Task counts per type × status (admin list, metrics). */
  counts(): Promise<{ type: SearchTaskType; status: SearchTaskStatus; n: number }[]> {
    return this.db.$queryRaw`
      SELECT type, status, count(*)::int AS n FROM search_index_tasks GROUP BY type, status`;
  }

  /** The REINDEX task of each alias (admin list). */
  reindexTasks() {
    return this.db.searchIndexTask.findMany({
      where: { type: 'REINDEX' },
      select: {
        entityId: true,
        status: true,
        attempts: true,
        lastError: true,
        startedAt: true,
        progress: true,
        updatedAt: true,
      },
    });
  }

  /** Keyset page of tasks in one status (oldest id first). */
  list(input: { status: SearchTaskStatus; type?: SearchTaskType; after?: string; limit: number }) {
    return this.db.searchIndexTask.findMany({
      where: {
        status: input.status,
        ...(input.type === undefined ? {} : { type: input.type }),
        ...(input.after === undefined ? {} : { id: { gt: input.after } }),
      },
      orderBy: { id: 'asc' },
      take: input.limit + 1,
      select: {
        id: true,
        type: true,
        entityId: true,
        status: true,
        attempts: true,
        lastError: true,
        nextAttemptAt: true,
        updatedAt: true,
      },
    }) as Promise<TaskRow[]>;
  }

  /** Status of one task (null = no such task). */
  async statusOf(id: string, tx: Tx): Promise<SearchTaskStatus | null> {
    const row = await tx.searchIndexTask.findUnique({ where: { id }, select: { status: true } });
    return row?.status ?? null;
  }

  /** FAILED → PENDING now with attempts reset (by ids, or every FAILED task of a type). */
  async retryFailed(
    input: { ids?: readonly string[]; type?: SearchTaskType },
    tx: Tx,
  ): Promise<number> {
    const res = await tx.searchIndexTask.updateMany({
      where: {
        status: 'FAILED',
        ...(input.ids === undefined ? {} : { id: { in: [...input.ids] } }),
        ...(input.type === undefined ? {} : { type: input.type }),
      },
      data: {
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: new Date(),
        lastError: null,
        updatedAt: new Date(),
      },
    });
    return res.count;
  }

  async audit(
    entry: {
      actorUserId: string;
      action: string;
      targetType: string;
      targetId: string;
      reason: string | null;
      details?: Prisma.InputJsonValue;
      requestId: string;
      ip: string | null;
    },
    tx: Tx,
  ): Promise<void> {
    await tx.searchAuditLog.create({ data: { id: uuidv7(), ...entry } });
  }
}
