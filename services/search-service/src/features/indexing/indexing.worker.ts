import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Logger } from '@farmx/common/logger';
import type { VariantFactsV1 } from '@farmx/infra/events';
import type { StockSearchDocV1 } from '@farmx/infra/search';

import type { Embedder } from '../../adapters/embedder.js';
import type { Metrics } from '../../adapters/metrics.js';
import type { OwnerClient } from '../../adapters/owners.js';
import {
  type BuiltDoc,
  INDEXES,
  type IndexDef,
  aliasOf,
  contentHashOf,
  indexOfTask,
} from './indexing.indexes.js';
import type { ClaimedTask, EntityTaskType, IndexingRepository } from './indexing.repository.js';
import type { IndexStore } from './indexing.store.js';

const BATCH = 50;
const REINDEX_PAGE = 200;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The lease of one claimed batch: heartbeat every 30 s; aborts the work when every row is lost. */
class Lease {
  private readonly controller = new AbortController();
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly repo: IndexingRepository,
    readonly token: string,
    private readonly ids: readonly string[],
    private readonly logger: Logger,
  ) {
    this.timer = setInterval(() => void this.beat(), 30_000);
    this.timer.unref();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  private async beat(): Promise<void> {
    try {
      if ((await this.repo.renew(this.ids, this.token)).size === 0)
        this.controller.abort(new Error('lease lost'));
    } catch (err) {
      this.logger.warn({ err }, 'index lease heartbeat failed');
    }
  }

  /** Fence before a write: the task rows of `ids` this worker still holds. */
  fence(ids: readonly string[]): Promise<Set<string>> {
    return this.repo.renew(ids, this.token);
  }

  close(): void {
    clearInterval(this.timer);
  }
}

type Prior = Map<string, Record<string, unknown>>;

/**
 * Index worker (D-66): an entity loop (batches of ≤ 50, polled every second when idle) and a
 * separate REINDEX loop (one task at a time), plus the per-replica index-state refresh. Owner docs
 * are re-read on every task, written with `external_gte` versions, and every write is fenced.
 */
export class IndexWorker {
  private stopped = true;
  private loops: Promise<void>[] = [];
  private refreshTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly deps: {
      indexingRepository: IndexingRepository;
      indexStore: IndexStore;
      ownerClient: OwnerClient;
      embedder: Embedder;
      metrics: Metrics;
      logger: Logger;
    },
  ) {}

  /**
   * Every replica: bootstrap (retried until OpenSearch answers) + state refresh each minute.
   * Worker replicas (`runLoops`) also run the entity and reindex loops after the bootstrap.
   */
  start(runLoops: boolean): void {
    this.stopped = false;
    const boot = async () => {
      while (!this.stopped) {
        try {
          await this.deps.indexStore.bootstrap();
          return true;
        } catch (err) {
          this.deps.logger.error({ err }, 'OpenSearch bootstrap failed; retrying in 10 s');
          await sleep(10_000);
        }
      }
      return false;
    };
    this.loops.push(
      boot().then(async (ok) => {
        if (!ok) return;
        this.refreshTimer = setInterval(() => {
          this.deps.indexStore.refresh().catch((err: unknown) => {
            this.deps.logger.warn({ err }, 'index state refresh failed');
          });
        }, 60_000);
        this.refreshTimer.unref();
        if (!runLoops) return;
        await Promise.all([
          this.loop(async () => (await this.runOnce()) >= BATCH, 1_000),
          this.loop(() => this.runReindexOnce(), 5_000),
        ]);
      }),
    );
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.refreshTimer);
    await Promise.allSettled(this.loops);
  }

  private async loop(step: () => Promise<boolean>, idleMs: number): Promise<void> {
    while (!this.stopped) {
      let busy = false;
      try {
        busy = await step();
      } catch (err) {
        this.deps.logger.error({ err }, 'index worker step failed');
      }
      if (!busy) await sleep(idleMs);
    }
  }

  /** One entity batch. Returns how many tasks were claimed (tests call it directly). */
  async runOnce(): Promise<number> {
    const repo = this.deps.indexingRepository;
    await repo.failCrashLoops();
    const token = randomUUID();
    const tasks = await repo.claim(token, BATCH);
    if (tasks.length === 0) return 0;
    const lease = new Lease(
      repo,
      token,
      tasks.map((t) => t.id),
      this.deps.logger,
    );
    try {
      const groups = new Map<EntityTaskType, ClaimedTask[]>();
      for (const t of tasks) {
        const type = t.type as EntityTaskType;
        groups.set(type, [...(groups.get(type) ?? []), t]);
      }
      for (const [type, group] of groups) {
        if (lease.signal.aborted) break;
        await this.runGroup(type, group, lease);
      }
    } finally {
      lease.close();
    }
    return tasks.length;
  }

  private async runGroup(type: EntityTaskType, group: ClaimedTask[], lease: Lease): Promise<void> {
    const { indexingRepository: repo, metrics, logger } = this.deps;
    try {
      const { ok, failed } = await this.indexEntities(type, group, lease);
      await repo.finishOk(ok, lease.token);
      for (const [taskId, reason] of failed) {
        metrics.taskFailures.inc({ type });
        await repo.finishFailed([taskId], lease.token, reason);
      }
    } catch (err) {
      metrics.taskFailures.inc({ type }, group.length);
      logger.warn({ err, type, count: group.length }, 'index tasks failed; retrying with backoff');
      await repo.finishFailed(
        group.map((t) => t.id),
        lease.token,
        errorText(err),
      );
    }
  }

  /** Hydrate → build → vectors → fan-out → fence → versioned bulk. Ids are task ids. */
  private async indexEntities(
    type: EntityTaskType,
    group: ClaimedTask[],
    lease: Lease,
  ): Promise<{ ok: string[]; failed: Map<string, string> }> {
    const { ownerClient, indexStore, metrics } = this.deps;
    const def = indexOfTask(type);
    const alias = aliasOf(def.name);
    const taskOf = new Map(group.map((t) => [t.entityId, t.id]));
    const page = await ownerClient.byIds(def.taskType, [...taskOf.keys()], lease.signal);
    const built = (await this.build(def, page.docs, lease.signal)).filter((b) => taskOf.has(b.id));
    const prior = await this.prior(def, alias, built, lease.signal);
    const docs = await this.withVectors(
      def,
      built,
      prior,
      indexStore.state(def.name).vectorsReady,
      lease.signal,
    );
    // Before the write: a failure here retries the group while the old names are still visible.
    await this.fanOut(def, built, prior);
    const present = new Set(built.map((b) => b.id));
    // In `deleted`, or missing from the answer: the entity is gone from the index.
    const deletes = [...taskOf.keys()].filter((id) => !present.has(id));
    const owned = await lease.fence(group.map((t) => t.id));
    const mine = (entityId: string) => owned.has(taskOf.get(entityId) ?? '');
    const result = await indexStore.write(
      alias,
      docs.filter((d) => mine(d.id)),
      deletes.filter(mine),
      Number(page.asOf),
      lease.signal,
    );
    metrics.indexed.inc({ type, op: 'index' }, docs.length);
    metrics.indexed.inc({ type, op: 'delete' }, deletes.length);
    const ok: string[] = [];
    const failed = new Map<string, string>();
    for (const [entityId, taskId] of taskOf) {
      if (!owned.has(taskId)) continue; // another worker holds it now
      const reason = result.failed.get(entityId);
      if (reason === undefined) ok.push(taskId);
      else failed.set(taskId, reason);
    }
    return { ok, failed };
  }

  /** Owner docs → OpenSearch docs (stock docs get names from product-service). */
  private async build(def: IndexDef, docs: unknown[], signal: AbortSignal): Promise<BuiltDoc[]> {
    const variants = new Map<string, VariantFactsV1>();
    if (def.name === 'inventory') {
      const ids = [...new Set((docs as StockSearchDocV1[]).map((d) => d.variantId))];
      for (let i = 0; i < ids.length; i += 100)
        for (const f of await this.deps.ownerClient.variantFacts(ids.slice(i, i + 100), signal))
          variants.set(f.variantId, f);
    }
    return docs.map((doc) => def.build(doc, { variants }));
  }

  /** Stored hashes (+ vectors) of the docs as they are now (vector indexes only). */
  private prior(def: IndexDef, alias: string, built: BuiltDoc[], signal: AbortSignal) {
    if (!def.vectors) return Promise.resolve<Prior>(new Map());
    return this.deps.indexStore.mget(
      alias,
      built.map((b) => b.id),
      ['contentHash', 'namesHash', 'embedding'],
      signal,
    );
  }

  /**
   * Vectors for vector indexes: reused when the text + model + dims hash is unchanged, else one
   * OpenAI call for the batch. Without usable vectors the doc is written keyword-only (the hash is
   * cleared so the next reindex embeds it).
   */
  private async withVectors(
    def: IndexDef,
    built: BuiltDoc[],
    prior: Prior,
    wantVectors: boolean,
    signal: AbortSignal,
  ): Promise<{ id: string; source: Record<string, unknown> }[]> {
    const { embedder } = this.deps;
    if (!def.vectors) return built.map((b) => ({ id: b.id, source: b.source }));
    const base = (b: BuiltDoc) => ({ ...b.source, namesHash: b.namesHash ?? null });
    if (!wantVectors)
      return built.map((b) => ({ id: b.id, source: { ...base(b), contentHash: null } }));
    const hashes = built.map((b) =>
      contentHashOf(b.embedText ?? '', embedder.model, embedder.dims),
    );
    const reuse = built.map((b, i) => {
      const p = prior.get(b.id);
      return p !== undefined && p.contentHash === hashes[i] && Array.isArray(p.embedding)
        ? (p.embedding as number[])
        : null;
    });
    const need = built.flatMap((b, i) =>
      reuse[i] === null && (b.embedText ?? '').trim() !== '' ? [i] : [],
    );
    const fresh =
      need.length === 0
        ? []
        : await embedder.embed(
            need.map((i) => built[i]?.embedText ?? ''),
            { signal },
          );
    const vectorAt = new Map(need.map((i, k) => [i, fresh[k]]));
    return built.map((b, i) => {
      const vector = reuse[i] ?? vectorAt.get(i) ?? null;
      return {
        id: b.id,
        source:
          vector === null
            ? { ...base(b), contentHash: null }
            : { ...base(b), contentHash: hashes[i], embedding: vector },
      };
    });
  }

  /** Names copied into other indexes changed → queue those docs (inventory ← products ← diseases). */
  private async fanOut(def: IndexDef, built: BuiltDoc[], prior: Prior): Promise<void> {
    const { indexStore, indexingRepository: repo } = this.deps;
    const changed = built
      .filter((b) => b.namesHash !== undefined && prior.has(b.id))
      .filter((b) => prior.get(b.id)?.namesHash !== b.namesHash)
      .map((b) => b.id);
    if (changed.length === 0) return;
    if (def.name === 'products')
      await repo.enqueue(
        'STOCK',
        await indexStore.idsByTerms(aliasOf('inventory'), 'productId', changed),
      );
    if (def.name === 'diseases')
      await repo.enqueue(
        'PRODUCT',
        await indexStore.idsByTerms(aliasOf('products'), 'diseaseIds', changed),
      );
  }

  /** One REINDEX task (its own loop and lease). Returns false when none was due. */
  async runReindexOnce(): Promise<boolean> {
    const { indexingRepository: repo, logger } = this.deps;
    const token = randomUUID();
    const task = await repo.claimReindex(token);
    if (task === null) return false;
    const lease = new Lease(repo, token, [task.id], logger);
    try {
      await this.reindex(task, lease);
      await repo.finishOk([task.id], token);
      logger.info({ alias: task.entityId }, 'reindex finished');
    } catch (err) {
      logger.error({ err, alias: task.entityId }, 'reindex failed');
      await repo.finishFailed([task.id], token, errorText(err));
    } finally {
      lease.close();
    }
    return true;
  }

  /**
   * Blue/green: build v(N+1) from owner pages (resumes after a crash from `progress`), swap the
   * alias atomically, re-queue the type's tasks touched since the start, drop the old version.
   */
  private async reindex(task: ClaimedTask, lease: Lease): Promise<void> {
    const { indexStore: store, ownerClient, indexingRepository: repo, embedder } = this.deps;
    const def = (INDEXES as Partial<Record<string, IndexDef>>)[task.entityId];
    if (def === undefined) throw new Error(`unknown index ${task.entityId}`);
    const alias = aliasOf(def.name);
    const lost = () => new Error('lease lost');
    const saved = (task.progress ?? {}) as Partial<{
      index: string;
      previous: string | null;
      after: string | null;
      done: number;
    }>;
    let progress: { index: string; previous: string | null; after: string | null; done: number };
    if (
      saved.index !== undefined &&
      saved.index !== store.state(def.name).index &&
      (await store.exists(saved.index))
    ) {
      progress = {
        index: saved.index,
        previous: saved.previous ?? null,
        after: saved.after ?? null,
        done: saved.done ?? 0,
      };
    } else {
      progress = { ...(await store.createNextVersion(def)), after: null, done: 0 };
    }
    const startedAt = await repo.saveProgress(task.id, lease.token, progress);
    if (startedAt === null) throw lost();
    for (;;) {
      if (lease.signal.aborted) throw lost();
      const page = await ownerClient.page(def.taskType, progress.after, REINDEX_PAGE, lease.signal);
      const built = await this.build(def, page.docs, lease.signal);
      // Vectors are reused from the live index when text + model + dims are unchanged.
      const docs = await this.withVectors(
        def,
        built,
        await this.prior(def, alias, built, lease.signal),
        def.vectors && embedder.enabled,
        lease.signal,
      );
      if ((await lease.fence([task.id])).size === 0) throw lost();
      const result = await store.write(progress.index, docs, [], Number(page.asOf), lease.signal);
      const firstFailure = result.failed.values().next();
      if (!firstFailure.done) throw new Error(`reindex write failed: ${firstFailure.value}`);
      progress = { ...progress, after: page.nextAfter, done: progress.done + docs.length };
      if ((await repo.saveProgress(task.id, lease.token, progress)) === null) throw lost();
      if (page.nextAfter === null) break;
    }
    if ((await lease.fence([task.id])).size === 0) throw lost();
    await store.swap(def, progress.previous, progress.index);
    await store.refresh();
    await repo.requeueSince(def.taskType, startedAt);
    if (progress.previous !== null && progress.previous !== progress.index)
      await store.drop(progress.previous);
  }
}
