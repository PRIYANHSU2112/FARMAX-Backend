import { AppError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { UpstreamRefusal } from '../../adapters/internal-http.js';
import type { Caller } from '../../middleware/guards.js';
import { actorOf, conflict, found, inStatus } from '../../shared/helpers.js';
import { applicationKind } from '../applications/index.js';
import { type SagaKind, type StepCtx, advertiserLinkKind, inviteKind } from './sagas.kinds.js';
import type { SagaRow } from './sagas.repository.js';

const MAX_ATTEMPTS = 5;
const OPEN = ['RUNNING', 'NEEDS_ATTENTION'] as const;
const errText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 500);
/** A business refusal (4xx from a service, or a local 4xx) will not fix itself by retrying. */
const isRefusal = (err: unknown) =>
  (err instanceof UpstreamRefusal && err.status !== 429) || (err instanceof AppError && err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 429);

/**
 * D-79 vendor sagas. Each step is idempotent on the saga's keys; the runner records every step, so a
 * crash or a retry continues where it stopped. 5 failed attempts (or a business refusal at once) →
 * NEEDS_ATTENTION: staff Retry or Roll back (undo in reverse; only what the saga created). Runs
 * start right after commit and BullMQ is the net (the sweeper restarts quiet RUNNING sagas).
 */
export class SagasService {
  constructor(
    private readonly deps: Pick<Cradle, 'sagasRepository' | 'runInTransaction' | 'auditService' | 'jobsRuntime' | 'redis' | 'logger' | 'upstreams' | 'profilesService' | 'tasksService' | 'applicationsRepository'>,
  ) {}

  private get repo() {
    return this.deps.sagasRepository;
  }

  private kind(name: string): SagaKind {
    switch (name) {
      case 'APPLICATION':
        return applicationKind(this.deps);
      case 'ADVERTISER_LINK':
        return advertiserLinkKind(this.deps);
      case 'INVITE':
        return inviteKind(this.deps);
      default:
        throw new Error(`Unknown saga kind ${name}`);
    }
  }

  /** New run of `kind` for `sourceId` in the caller's transaction (409 SAGA_OPEN while one is open). Call kick(id) after commit. */
  async start(tx: Tx, kind: string, sourceId: string, input: object, startedBy: string | null, vendorId: string | null = null): Promise<SagaRow> {
    const last = await this.repo.latest(kind, sourceId, tx);
    if (last !== null && (OPEN as readonly string[]).includes(last.status))
      throw conflict('SAGA_OPEN', 'A run for this record is still open; retry or roll it back first', { sagaId: last.id, status: last.status });
    const saga = await this.repo.create(tx, { kind, sourceId, runNo: (last?.runNo ?? 0) + 1, vendorId, input, startedBy }, this.kind(kind).steps.map((s) => s.name));
    await this.deps.auditService.record(tx, { userId: startedBy, ip: null, requestId: null }, { action: 'saga.started', targetType: 'saga', targetId: saga.id, after: { kind, sourceId, runNo: saga.runNo } });
    return saga;
  }

  /** Runs now (after commit) with a BullMQ backstop a minute later. */
  kick(sagaId: string, attempt = 0): void {
    setImmediate(() => {
      this.run(sagaId).catch((err: unknown) => { this.deps.logger.error({ err, sagaId }, 'saga run failed'); });
    });
    void this.deps.jobsRuntime.schedule({ name: 'saga-run', data: { sagaId } }, new Date(Date.now() + 60_000 * 2 ** Math.min(attempt, 5)), `${sagaId}_${String(attempt)}_${String(Date.now())}`);
  }

  /** One pass: runs the pending steps in order; stops at the first failure. */
  async run(sagaId: string): Promise<void> {
    const lockKey = `vendor:saga-lock:${sagaId}`;
    if ((await this.deps.redis.set(lockKey, '1', 'EX', 120, 'NX')) === null) return;
    try {
      const saga = await this.repo.find(sagaId);
      if (saga?.status !== 'RUNNING') return;
      const kind = this.kind(saga.kind);
      const ctx: StepCtx = { saga, input: saga.input as Record<string, unknown>, results: {}, actorUserId: saga.startedBy ?? '' };
      for (const row of saga.steps) {
        const def = kind.steps[row.step - 1];
        if (def === undefined) continue;
        if (row.status === 'DONE' || row.status === 'SKIPPED') {
          ctx.results[def.name] = (row.result ?? {}) as Record<string, unknown>;
          continue;
        }
        try {
          const out = await def.run(ctx);
          await this.repo.stepResult(sagaId, row.step, out.skipped === true ? 'SKIPPED' : 'DONE', out.result);
          ctx.results[def.name] = out.result;
          if (typeof out.result.vendorId === 'string') await this.repo.setVendor(sagaId, out.result.vendorId);
        } catch (err) {
          const attempts = row.attempts + 1;
          const terminal = attempts >= MAX_ATTEMPTS || isRefusal(err);
          await this.repo.stepFailed(sagaId, row.step, attempts, errText(err));
          if (terminal) {
            await this.repo.setStatus(sagaId, ['RUNNING'], { status: 'NEEDS_ATTENTION', lastError: `${def.name}: ${errText(err)}` });
            this.deps.logger.warn({ sagaId, step: def.name }, 'saga needs attention');
          } else {
            await this.repo.touch(sagaId);
            this.kick(sagaId, attempts);
          }
          return;
        }
      }
      await this.deps.runInTransaction(async (tx) => {
        if (!(await this.repo.setStatus(sagaId, ['RUNNING'], { status: 'DONE', lastError: null, finishedAt: new Date() }, tx))) return;
        await kind.onDone?.(tx, saga, ctx.results);
        await this.deps.auditService.record(tx, { userId: saga.startedBy, ip: null, requestId: null }, { action: 'saga.done', targetType: 'saga', targetId: sagaId, after: { kind: saga.kind } });
      });
    } finally {
      await this.deps.redis.del(lockKey);
    }
  }

  /** Staff: NEEDS_ATTENTION → RUNNING; the failed step starts again from attempt 0. */
  async retry(caller: Caller, id: string, reason: string) {
    await this.deps.runInTransaction(async (tx) => {
      const saga = inStatus(found(await this.repo.find(id, tx), 'Saga'), ['NEEDS_ATTENTION']);
      for (const s of saga.steps.filter((x) => x.status === 'FAILED')) await this.repo.resetStep(tx, id, s.step);
      if (!(await this.repo.setStatus(id, ['NEEDS_ATTENTION'], { status: 'RUNNING', lastError: null }, tx))) throw conflict('BUSY', 'Changed by someone else; reload');
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'saga.retried', targetType: 'saga', targetId: id, reason });
    });
    this.kick(id);
    return this.get(id);
  }

  /** Staff: undo the done steps in reverse. Undo errors keep it NEEDS_ATTENTION (roll back again later). */
  async rollback(caller: Caller, id: string, reason: string) {
    const lockKey = `vendor:saga-lock:${id}`;
    if ((await this.deps.redis.set(lockKey, '1', 'EX', 120, 'NX')) === null) throw conflict('BUSY', 'This saga is running; try again in a minute');
    try {
      const saga = inStatus(found(await this.repo.find(id), 'Saga'), ['NEEDS_ATTENTION']);
      const kind = this.kind(saga.kind);
      const ctx: StepCtx = { saga, input: saga.input as Record<string, unknown>, results: {}, actorUserId: caller.userId };
      for (const row of saga.steps) {
        const def = kind.steps[row.step - 1];
        if (def !== undefined && (row.status === 'DONE' || row.status === 'SKIPPED')) ctx.results[def.name] = (row.result ?? {}) as Record<string, unknown>;
      }
      for (const row of [...saga.steps].reverse()) {
        const def = kind.steps[row.step - 1];
        if (def === undefined || row.status !== 'DONE') continue;
        try {
          await def.undo?.(ctx, (row.result ?? {}) as Record<string, unknown>);
          await this.repo.stepResult(id, row.step, 'UNDONE', null);
        } catch (err) {
          await this.repo.setStatus(id, ['NEEDS_ATTENTION'], { status: 'NEEDS_ATTENTION', lastError: `roll back ${def.name}: ${errText(err)}` });
          throw conflict('ROLLBACK_FAILED', `Roll back stopped at "${def.name}"; fix it and roll back again`, { step: def.name });
        }
      }
      await this.deps.runInTransaction(async (tx) => {
        await this.repo.setStatus(id, ['NEEDS_ATTENTION'], { status: 'ROLLED_BACK', finishedAt: new Date() }, tx);
        await kind.onRolledBack?.(tx, saga);
        await this.deps.auditService.record(tx, actorOf(caller), { action: 'saga.rolled_back', targetType: 'saga', targetId: id, reason });
      });
    } finally {
      await this.deps.redis.del(lockKey);
    }
    return this.get(id);
  }

  async get(id: string) {
    return found(await this.repo.find(id), 'Saga');
  }

  async list(q: { status?: string; kind?: string; sourceId?: string; cursor?: string; limit: number }) {
    return this.repo.list(q);
  }

  /** Sweeper: restart RUNNING sagas idle for 3 minutes (crash between steps). */
  async sweep(): Promise<void> {
    for (const s of await this.repo.stale(new Date(Date.now() - 3 * 60_000))) await this.run(s.id);
  }
}
