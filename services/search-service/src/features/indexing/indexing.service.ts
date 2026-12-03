import { NotFoundError } from '@farmx/common/errors';
import { toPage } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Actor } from '../../middleware/guards.js';
import { conflict } from '../../middleware/http.js';
import { INDEXES, INDEX_NAMES, type IndexName, aliasOf } from './indexing.indexes.js';
import type { EntityTaskType } from './indexing.repository.js';

type TaskStatus = 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED';

/** Admin operations on the indexes (D-66): state, reindex, failed tasks, retry. */
export class IndexingService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'indexingRepository' | 'indexStore' | 'embedder' | 'runInTransaction'
    >,
  ) {}

  /** One row per index: live version, doc count, vector state, task counts, reindex progress. */
  async indexes() {
    const { indexingRepository: repo, indexStore: store, embedder } = this.deps;
    const [counts, reindexTasks, disk] = await Promise.all([
      repo.counts(),
      repo.reindexTasks(),
      store.diskUsedRatio().catch(() => null),
    ]);
    const indexes = await Promise.all(
      INDEX_NAMES.map(async (name) => {
        const def = INDEXES[name];
        const state = store.state(name);
        const tasks = Object.fromEntries(
          (['PENDING', 'RUNNING', 'DONE', 'FAILED'] as const).map((s) => [
            s.toLowerCase(),
            counts.find((c) => c.type === def.taskType && c.status === s)?.n ?? 0,
          ]),
        );
        const reindex = reindexTasks.find((t) => t.entityId === name) ?? null;
        return {
          name,
          alias: aliasOf(name),
          index: state.index,
          docs: await store.count(aliasOf(name)).catch(() => null),
          vectors: def.vectors,
          vectorsReady: state.vectorsReady,
          embeddingModel: state.embeddingModel,
          embeddingDims: state.embeddingDims,
          // Mappings changed in code, or vectors built with another model than the env says.
          reindexNeeded:
            state.index !== null &&
            (state.stale || (def.vectors && embedder.enabled && !state.vectorsReady)),
          tasks,
          reindex:
            reindex === null
              ? null
              : {
                  status: reindex.status,
                  attempts: reindex.attempts,
                  lastError: reindex.lastError,
                  startedAt: reindex.startedAt,
                  progress: reindex.progress,
                  updatedAt: reindex.updatedAt,
                },
        };
      }),
    );
    // Percent (0–100); at ~95 % OpenSearch makes indexes read-only.
    return { indexes, opensearchDiskUsedPct: disk === null ? null : Math.round(disk * 1000) / 10 };
  }

  /** Queue a blue/green rebuild. 409 while one is PENDING or RUNNING for the same index. */
  async reindex(actor: Actor, name: IndexName, reason: string) {
    const { indexingRepository: repo, runInTransaction } = this.deps;
    await runInTransaction(async (tx) => {
      if (!(await repo.requestReindex(name, tx)))
        throw conflict(
          'REINDEX_IN_PROGRESS',
          'A reindex of this index is already queued or running',
        );
      await repo.audit(
        {
          actorUserId: actor.userId,
          action: 'search.reindex',
          targetType: 'index',
          targetId: name,
          reason,
          requestId: actor.requestId,
          ip: actor.ip,
        },
        tx,
      );
    });
    return { name, status: 'PENDING' as const };
  }

  async tasks(query: {
    status: TaskStatus;
    type?: EntityTaskType | 'REINDEX';
    cursor?: string;
    limit: number;
  }) {
    const rows = await this.deps.indexingRepository.list({
      status: query.status,
      ...(query.type === undefined ? {} : { type: query.type }),
      ...(query.cursor === undefined ? {} : { after: query.cursor }),
      limit: query.limit,
    });
    return toPage(rows, query.limit);
  }

  /** FAILED → PENDING (by ids or a whole type), audited. */
  async retry(
    actor: Actor,
    input: { ids?: string[]; type?: EntityTaskType | 'REINDEX'; reason: string },
  ) {
    const { indexingRepository: repo, runInTransaction } = this.deps;
    const retried = await runInTransaction(async (tx) => {
      const n = await repo.retryFailed(
        {
          ...(input.ids === undefined ? {} : { ids: input.ids }),
          ...(input.type === undefined ? {} : { type: input.type }),
        },
        tx,
      );
      await repo.audit(
        {
          actorUserId: actor.userId,
          action: 'search.tasks_retry',
          targetType: 'tasks',
          targetId: input.type ?? 'ids',
          reason: input.reason,
          details: { ids: input.ids ?? null, type: input.type ?? null, retried: n },
          requestId: actor.requestId,
          ip: actor.ip,
        },
        tx,
      );
      return n;
    });
    return { retried };
  }

  /**
   * One FAILED task → PENDING (the panel's row / bulk Retry: one call per row). 404 when the task
   * does not exist, 409 `TASK_NOT_FAILED` when it is not FAILED (already retried or running).
   */
  async retryOne(actor: Actor, id: string, reason: string) {
    const { indexingRepository: repo, runInTransaction } = this.deps;
    return runInTransaction(async (tx) => {
      if ((await repo.retryFailed({ ids: [id] }, tx)) === 0) {
        const status = await repo.statusOf(id, tx);
        if (status === null) throw new NotFoundError('Task');
        throw conflict('TASK_NOT_FAILED', `This task is ${status}, not FAILED`);
      }
      await repo.audit(
        {
          actorUserId: actor.userId,
          action: 'search.task_retry',
          targetType: 'task',
          targetId: id,
          reason,
          requestId: actor.requestId,
          ip: actor.ip,
        },
        tx,
      );
      return { id, status: 'PENDING' as const };
    });
  }
}
