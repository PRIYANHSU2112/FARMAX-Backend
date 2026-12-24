import { AppError, ValidationError } from '@farmx/common/errors';
import { feedCursor } from '@farmx/common/feeds';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import {
  actorOf,
  atVersion,
  conflict,
  found,
  inStatus,
  omit,
  pageOf,
  plain,
} from '../../shared/helpers.js';
import { CannotPost, SyncContext } from './sync.context.js';
import type { IssueQuery } from './sync.repository.js';
import { SOURCES } from './sync.sources.js';
import type { FeedRow, StaffRow, SyncSource } from './sync.types.js';

const PAGE = 200;
/** Small enough for one transaction on a database far away. */
const CHUNK = 10;
/** Two rows written in the same moment can become visible in either order: read a little again. */
const OVERLAP_MS = 2 * 60_000;
const DAY_MS = 86_400_000;
/** A source is late when the hourly read failed this long. */
const LATE_MS = 3 * 3_600_000;
const NO_ID = '00000000-0000-0000-0000-000000000000';

/** Why a record would not post, in one line. */
const reasonOf = (err: unknown): string => {
  if (err instanceof ValidationError) {
    const issues = (err.details as { issues?: { message: string }[] } | undefined)?.issues ?? [];
    return issues.map((i) => i.message).join('; ') || err.message;
  }
  if (err instanceof CannotPost || err instanceof AppError) return err.message;
  return 'Could not be posted; the technical team can see why in the log';
};

/**
 * Reads the money records of the other services in change order and posts them. The cursor moves on
 * even when a record would not post: that record goes to "Needs attention" and is tried again every
 * 10 minutes, so one bad record never stops the rest.
 */
export class SyncService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'config'
      | 'logger'
      | 'upstreams'
      | 'runInTransaction'
      | 'syncRepository'
      | 'syncChecks'
      | 'documentsRepository'
      | 'itemsRepository'
      | 'ledgerRepository'
      | 'ledgerPosting'
      | 'rulesService'
      | 'auditRepository'
      | 'jobsRuntime'
    >,
  ) {}

  private get repo() {
    return this.deps.syncRepository;
  }

  /** Runs `work` with everything a source needs, in one transaction. */
  async inContext<T>(work: (ctx: SyncContext) => Promise<T>): Promise<T> {
    const [warehouses, rules] = await Promise.all([
      this.deps.upstreams.warehouseFacts(),
      this.deps.rulesService.load(),
    ]);
    const given = {
      gstins: new Map([...warehouses.values()].map((w) => [w.id, w.gstin])),
      companyGstin: this.deps.config.SELLER_GSTIN,
      rules,
    };
    return this.deps.runInTransaction(async (tx) => {
      const ctx = new SyncContext(tx, this.deps, given);
      const result = await work(ctx);
      await ctx.flush();
      return result;
    });
  }

  private source(key: string): SyncSource {
    const source = SOURCES.find((s) => s.key === key);
    if (source === undefined) throw new Error(`Unknown accounting source ${key}`);
    return source;
  }

  /** Reads one source from its cursor (or from `since`) to its end. */
  async run(key: string, since?: Date): Promise<{ read: number; failed: number }> {
    const source = this.source(key);
    const { upstreams, logger } = this.deps;
    await this.repo.started(key);
    const saved = (await this.repo.cursor(key))?.cursor ?? null;
    const from =
      saved === null ? null : new Date(new Date(saved.slice(0, 24)).getTime() - OVERLAP_MS);
    const start = from === null || since === undefined || from < since ? from : since;
    let after = start === null ? null : feedCursor({ at: start, id: NO_ID });
    let read = 0;
    let failed = 0;
    try {
      // Nothing can post without our GSTINs: a warehouse-service that is down is not the record's fault.
      await upstreams.warehouseFacts();
      for (;;) {
        const page = await upstreams.feed<FeedRow>(source.service, source.path, after, PAGE);
        for (let i = 0; i < page.items.length; i += CHUNK)
          failed += await this.applyAll(source, page.items.slice(i, i + CHUNK));
        read += page.items.length;
        if (page.nextCursor === null || page.nextCursor === after) break;
        after = page.nextCursor;
        await this.deps.runInTransaction((tx) => this.repo.advance(tx, key, page.nextCursor ?? ''));
        if (page.items.length < PAGE) break;
      }
      await this.repo.finished(key, null);
    } catch (err) {
      logger.warn({ err, source: key }, 'accounting source not read');
      await this.repo.finished(key, reasonOf(err));
      throw err;
    }
    return { read, failed };
  }

  /** A batch in one transaction; when something in it fails, each record on its own. */
  private async applyAll(source: SyncSource, rows: readonly FeedRow[]): Promise<number> {
    const refs = rows.map((r) => `${source.key}:${r.id}`);
    try {
      await this.inContext(async (ctx) => {
        for (const row of rows) await source.apply(ctx, row);
        await this.repo.clear(ctx.tx, 'POSTING', refs);
      });
      return 0;
    } catch (err) {
      const first = rows[0];
      if (rows.length === 1 && first !== undefined) {
        await this.fail(source, first, err);
        return 1;
      }
    }
    let failed = 0;
    for (const row of rows) failed += await this.applyAll(source, [row]);
    return failed;
  }

  private async fail(source: SyncSource, row: FeedRow, err: unknown): Promise<void> {
    if (!(err instanceof CannotPost))
      this.deps.logger.error({ err, source: source.key, id: row.id }, 'record not posted');
    await this.deps.runInTransaction((tx) =>
      this.repo.raise(tx, {
        kind: 'POSTING',
        refKey: `${source.key}:${row.id}`,
        source: source.key,
        subject: source.subject(row),
        detail: reasonOf(err),
        payload: row,
      }),
    );
  }

  /** Every source; one that is down does not stop the others. */
  async runAll(since?: Date): Promise<{ read: number; failed: number; down: string[] }> {
    const total = { read: 0, failed: 0, down: [] as string[] };
    for (const s of SOURCES)
      try {
        const r = await this.run(s.key, since);
        total.read += r.read;
        total.failed += r.failed;
      } catch {
        total.down.push(s.key);
      }
    await this.deps.syncChecks.sources(this.late(await this.sources()));
    await this.deps.syncChecks.hourly();
    return total;
  }

  /** Night run: re-reads three days, then the checks nobody waits for. */
  async daily(): Promise<void> {
    const { down } = await this.runAll(new Date(Date.now() - 3 * DAY_MS));
    await this.retryOpen();
    // A dispatch nobody could read would look like goods that never left.
    if (!down.includes('dispatches') && !down.includes('invoices')) await this.monthEnds(3);
    if (!down.includes('wallet_entries')) await this.points(3);
    await this.deps.syncChecks.all();
  }

  /** After Rebuild: every record from the first one, then the entries of the past month ends. */
  async readAll(): Promise<void> {
    await this.runAll(new Date(0));
    await this.monthEnds(60);
    await this.points(60);
  }

  /** The GST of invoices that had not left by the end of the last `months` months. */
  async monthEnds(months: number): Promise<number> {
    return this.deps.syncChecks.undispatched(months, (work) => this.inContext(work));
  }

  /** Points as a liability, when the CA wants it. */
  points(months: number): Promise<number> {
    return this.deps.syncChecks.points(months, (work) => this.inContext(work));
  }

  async retryOpen(): Promise<{ tried: number; failed: number }> {
    await this.deps.upstreams.warehouseFacts();
    const open = await this.repo.retryable(200);
    let failed = 0;
    for (const i of open)
      if (i.source !== null)
        failed += await this.applyAll(this.source(i.source), [i.payload as unknown as FeedRow]);
    return { tried: open.length, failed };
  }

  /** Rebuild: every source is read from its first row again (in the background, after COMMIT). */
  resetIn(tx: Tx): Promise<void> {
    return this.repo.resetCursors(tx);
  }
  async readAgain(): Promise<void> {
    await this.deps.jobsRuntime.resync();
  }

  // ── events ──

  eventHandlers(): EventHandlerMap {
    const handlers: EventHandlerMap = {};
    for (const s of SOURCES)
      for (const [name, delayMs] of Object.entries(s.events ?? {})) {
        const before = handlers[name];
        handlers[name] = async (event, tx) => {
          await before?.(event, tx);
          await this.deps.jobsRuntime.poke(s.key, delayMs);
        };
      }
    return handlers;
  }

  // ── screens ──

  /** "Updated at" of every source. */
  async sources() {
    const saved = new Map((await this.repo.cursors()).map((c) => [c.source, c]));
    return SOURCES.map((s) => {
      const c = saved.get(s.key);
      return {
        key: s.key,
        name: s.name,
        lastRunAt: c?.lastRunAt ?? null,
        lastOkAt: c?.lastOkAt ?? null,
        lastError: c?.lastError ?? null,
        late: c?.lastOkAt == null || Date.now() - c.lastOkAt.getTime() > LATE_MS,
      };
    });
  }

  private late(rows: Awaited<ReturnType<SyncService['sources']>>) {
    return rows.filter((r) => r.late);
  }

  async issues(q: IssueQuery) {
    return pageOf(await this.repo.issues(q), q.limit);
  }

  openCounts() {
    return this.repo.openCounts();
  }

  /** Reads one source (or all) now. */
  async runNow(c: Caller, key: string | null) {
    if (key !== null) this.source(key);
    await this.deps.runInTransaction((tx) =>
      this.deps.auditRepository.record(tx, actorOf(c), {
        action: 'sync.run',
        targetType: 'sync',
        targetId: key ?? 'all',
      }),
    );
    const queued = await this.deps.jobsRuntime.now(key);
    if (!queued) await (key === null ? this.runAll() : this.run(key));
    return { queued, sources: await this.sources() };
  }

  async retryIssue(c: Caller, id: string) {
    const issue = inStatus(found(await this.repo.issue(id), 'Item'), ['OPEN']);
    if (issue.kind !== 'POSTING' || issue.source === null)
      throw conflict('NOT_RETRYABLE', 'This item clears by itself once its cause is fixed');
    await this.deps.upstreams.warehouseFacts();
    await this.applyAll(this.source(issue.source), [issue.payload as unknown as FeedRow]);
    await this.deps.runInTransaction((tx) =>
      this.deps.auditRepository.record(tx, actorOf(c), {
        action: 'issue.retry',
        targetType: 'issue',
        targetId: id,
      }),
    );
    return this.issue(id);
  }

  /** Who takes care of it; null = nobody. */
  async assignIssue(
    c: Caller,
    id: string,
    input: { expectedVersion: number; ownerId: string | null },
  ) {
    if (
      input.ownerId !== null &&
      !(await this.assignees()).some((person) => person.id === input.ownerId)
    )
      throw new ValidationError([
        { path: 'ownerId', message: 'Choose somebody who may work in Accounting' },
      ]);
    await this.deps.runInTransaction(async (tx) => {
      const issue = inStatus(
        atVersion(await this.repo.lockIssue(tx, id), input.expectedVersion, 'Item'),
        ['OPEN'],
      );
      await this.repo.assign(tx, id, input.ownerId);
      await this.deps.auditRepository.record(tx, actorOf(c), {
        action: 'issue.assign',
        targetType: 'issue',
        targetId: id,
        before: { ownerId: issue.ownerId },
        after: { ownerId: input.ownerId },
      });
    });
    return this.issue(id);
  }

  /** Active staff who may work on the books. */
  async assignees(): Promise<StaffRow[]> {
    const people = await this.deps.upstreams.get<StaffRow[]>(
      'auth',
      '/internal/access/staff?permission=accounting.manage',
    );
    return people.filter((p) => p.status === 'ACTIVE');
  }

  /** Closed by a person who dealt with it elsewhere; the note says how. */
  async closeIssue(c: Caller, id: string, input: { expectedVersion: number; note: string }) {
    await this.deps.runInTransaction(async (tx) => {
      const issue = inStatus(
        atVersion(await this.repo.lockIssue(tx, id), input.expectedVersion, 'Item'),
        ['OPEN'],
      );
      if (issue.kind === 'POSTING')
        throw conflict(
          'MUST_POST',
          'A record that did not post must be corrected and posted; it cannot be closed',
        );
      await this.repo.close(tx, id, c.userId, input.note);
      await this.deps.auditRepository.record(tx, actorOf(c), {
        action: 'issue.close',
        targetType: 'issue',
        targetId: id,
        before: { subject: issue.subject, detail: issue.detail },
        reason: input.note,
      });
    });
    return this.issue(id);
  }

  async issue(id: string) {
    return plain(omit(found(await this.repo.issue(id), 'Item'), 'payload'));
  }
}
