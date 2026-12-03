import { randomUUID } from 'node:crypto';

import { readSnapshot } from '@farmx/database';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { IndexingRepository } from '../../src/features/indexing/indexing.repository.js';
import {
  DB_URL,
  buildTestApp,
  call,
  customer,
  data,
  errorOf,
  fakeOpenSearch,
  staff,
} from './harness.js';

const d = DB_URL === undefined ? describe.skip : describe;

d('search-service on a real Postgres (local 5433 only)', () => {
  let app: FastifyInstance;
  let repo: IndexingRepository;
  let db: FastifyInstance['diContainer']['cradle']['db'];
  const row = (entityId: string) => db.searchIndexTask.findFirstOrThrow({ where: { entityId } });

  beforeAll(async () => {
    app = await buildTestApp({ openSearch: fakeOpenSearch() });
    repo = app.diContainer.resolve('indexingRepository');
    db = app.diContainer.resolve('db');
  });
  afterAll(async () => {
    await app.close();
  });
  // The claim takes ANY due task, so each test starts from an empty queue.
  beforeEach(async () => {
    await db.$executeRaw`TRUNCATE search_index_tasks`;
  });

  it('10 concurrent events for one entity coalesce into one task (generation 10)', async () => {
    const id = `it-${randomUUID()}`;
    await Promise.all(Array.from({ length: 10 }, () => repo.enqueue('PRODUCT', [id])));
    expect(await db.searchIndexTask.count({ where: { entityId: id } })).toBe(1);
    expect((await row(id)).generation).toBe(10);
  });

  it('an event never steals a RUNNING task; finishing a stale generation goes back to PENDING', async () => {
    const id = `it-${randomUUID()}`;
    await repo.enqueue('PRODUCT', [id]);
    const token = randomUUID();
    const [claimed] = await repo.claim(token, 50);
    expect(claimed).toMatchObject({ entityId: id, attempts: 1 });
    await repo.enqueue('PRODUCT', [id]); // event arrives mid-flight
    expect(await row(id)).toMatchObject({ status: 'RUNNING', leaseToken: token, generation: 2 });
    await repo.finishOk([claimed?.id ?? ''], token);
    expect(await row(id)).toMatchObject({ status: 'PENDING', attempts: 0, leaseToken: null });
    const token2 = randomUUID();
    await repo.claim(token2, 50);
    await repo.finishOk([claimed?.id ?? ''], token2);
    expect((await row(id)).status).toBe('DONE');
  });

  it('a new event revives a FAILED task at once (attempts reset)', async () => {
    const id = `it-${randomUUID()}`;
    await repo.enqueue('ORDER', [id]);
    await db.searchIndexTask.updateMany({
      where: { entityId: id },
      data: { status: 'FAILED', attempts: 8, nextAttemptAt: new Date(Date.now() + 3_600_000) },
    });
    await repo.enqueue('ORDER', [id]);
    const r = await row(id);
    expect(r).toMatchObject({ status: 'PENDING', attempts: 0 });
    expect(r.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
  });

  it('two workers claim disjoint batches (SKIP LOCKED)', async () => {
    const ids = Array.from({ length: 20 }, () => `it-${randomUUID()}`);
    await repo.enqueue('PRODUCT', ids);
    const [a, b] = await Promise.all([repo.claim(randomUUID(), 15), repo.claim(randomUUID(), 15)]);
    const got = [...a, ...b].map((t) => t.entityId);
    expect(new Set(got).size).toBe(got.length);
    expect(got.length).toBe(20);
  });

  it('a lost lease is fenced: the old worker can neither renew nor finish', async () => {
    const id = `it-${randomUUID()}`;
    await repo.enqueue('STOCK', [id]);
    const tokenA = randomUUID();
    const [t] = await repo.claim(tokenA, 50);
    const taskId = t?.id ?? '';
    await db.searchIndexTask.update({ where: { id: taskId }, data: { leaseUntil: new Date(0) } });
    const tokenB = randomUUID();
    expect((await repo.claim(tokenB, 50)).map((x) => x.id)).toEqual([taskId]);
    expect((await repo.renew([taskId], tokenA)).size).toBe(0);
    await repo.finishOk([taskId], tokenA);
    await repo.finishFailed([taskId], tokenA, 'late');
    expect(await row(id)).toMatchObject({ status: 'RUNNING', leaseToken: tokenB, attempts: 2 });
    expect([...(await repo.renew([taskId], tokenB))]).toEqual([taskId]);
  });

  it('a task that keeps crashing the worker becomes FAILED after 8 claims', async () => {
    const id = `it-${randomUUID()}`;
    await repo.enqueue('PRODUCT', [id]);
    await db.searchIndexTask.updateMany({
      where: { entityId: id },
      data: { status: 'RUNNING', attempts: 8, leaseUntil: new Date(0), leaseToken: randomUUID() },
    });
    expect(await repo.claim(randomUUID(), 50)).toEqual([]);
    await repo.failCrashLoops();
    expect(await row(id)).toMatchObject({ status: 'FAILED' });
  });

  it('failure backoff: 30 s after the first attempt', async () => {
    const id = `it-${randomUUID()}`;
    await repo.enqueue('PRODUCT', [id]);
    const token = randomUUID();
    const [t] = await repo.claim(token, 50);
    await repo.finishFailed([t?.id ?? ''], token, 'owner down');
    const r = await row(id);
    expect(r.status).toBe('PENDING');
    const wait = r.nextAttemptAt.getTime() - Date.now();
    expect(wait).toBeGreaterThan(25_000);
    expect(wait).toBeLessThan(35_000);
  });

  it('10 concurrent reindex requests queue exactly one; DONE can be queued again', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => repo.requestReindex('orders')),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await repo.requestReindex('orders')).toBe(false);
    await db.searchIndexTask.updateMany({ where: { type: 'REINDEX' }, data: { status: 'DONE' } });
    expect(await repo.requestReindex('orders')).toBe(true);
  });

  it('readSnapshot: µs asOf, and a commit after the snapshot is invisible inside it', async () => {
    const marker = `snap-${randomUUID()}`.slice(0, 40);
    const { asOf, result } = await readSnapshot(db, async (tx) => {
      const before = await tx.searchQueryLog.count({ where: { query: marker } });
      await db.searchQueryLog.create({
        data: {
          id: randomUUID(),
          callerType: 'ANON',
          query: marker,
          types: [],
          mode: 'KEYWORD',
          resultCount: 0,
          tookMs: 1,
        },
      });
      const after = await tx.searchQueryLog.count({ where: { query: marker } });
      return { before, after };
    });
    expect(asOf).toMatch(/^\d{16}$/);
    expect(Math.abs(Number(asOf) / 1000 - Date.now())).toBeLessThan(60_000);
    expect(result).toEqual({ before: 0, after: 0 });
    expect(await db.searchQueryLog.count({ where: { query: marker } })).toBe(1);
  });

  it('admin: reindex is 409 while queued and audited; FAILED tasks list + retry', async () => {
    const admin = staff(['search.admin']);
    const r1 = await call(app, 'POST', '/admin/search/indexes/diseases/reindex', admin, {
      reason: 'mapping changed',
    });
    expect(r1.statusCode).toBe(200);
    const r2 = await call(app, 'POST', '/admin/search/indexes/diseases/reindex', admin, {
      reason: 'mapping changed',
    });
    expect(r2.statusCode).toBe(409);
    expect(errorOf(r2).details).toMatchObject({ reason: 'REINDEX_IN_PROGRESS' });
    expect(
      await db.searchAuditLog.count({ where: { targetId: 'diseases', action: 'search.reindex' } }),
    ).toBeGreaterThan(0);

    const id = `it-${randomUUID()}`;
    await repo.enqueue('ORDER', [id]);
    await db.searchIndexTask.updateMany({
      where: { entityId: id },
      data: { status: 'FAILED', lastError: 'x' },
    });
    const list = await call(app, 'GET', '/admin/search/tasks?status=FAILED&type=ORDER', admin);
    expect(data<{ entityId: string }[]>(list).map((t) => t.entityId)).toContain(id);
    const retry = await call(app, 'POST', '/admin/search/tasks/retry', admin, {
      type: 'ORDER',
      reason: 'owner is back',
    });
    expect(data<{ retried: number }>(retry).retried).toBeGreaterThan(0);
    expect((await row(id)).status).toBe('PENDING');

    // One task (the panel's row / bulk Retry): FAILED → PENDING, then 409, unknown id → 404.
    await db.searchIndexTask.updateMany({ where: { entityId: id }, data: { status: 'FAILED' } });
    const taskId = (await row(id)).id;
    const one = await call(app, 'POST', `/admin/search/tasks/${taskId}/retry`, admin, {
      reason: 'owner is back',
    });
    expect(one.statusCode).toBe(200);
    expect(data<{ status: string }>(one).status).toBe('PENDING');
    const again = await call(app, 'POST', `/admin/search/tasks/${taskId}/retry`, admin, {
      reason: 'owner is back',
    });
    expect(again.statusCode).toBe(409);
    expect(errorOf(again).details).toMatchObject({ reason: 'TASK_NOT_FAILED' });
    const unknown = await call(app, 'POST', `/admin/search/tasks/${randomUUID()}/retry`, admin, {
      reason: 'owner is back',
    });
    expect(unknown.statusCode).toBe(404);
    expect(
      await db.searchAuditLog.count({ where: { targetId: taskId, action: 'search.task_retry' } }),
    ).toBe(1);
  });

  it('history: own distinct queries, clear keeps anonymous analytics; user.deleted forgets too', async () => {
    const me = customer();
    for (const q of ['urea', 'urea', 'call 98765 43210'])
      await call(app, 'GET', `/search?q=${encodeURIComponent(q)}`, me);
    await app.diContainer.resolve('queryLog').flush();
    const history = data<{ query: string }[]>(await call(app, 'GET', '/search/history', me));
    expect(history.map((h) => h.query)).toEqual(['call #', 'urea']);
    expect(
      data<{ cleared: number }>(await call(app, 'DELETE', '/search/history', me)).cleared,
    ).toBe(3);
    expect(data<unknown[]>(await call(app, 'GET', '/search/history', me))).toEqual([]);

    const other = customer();
    await call(app, 'GET', '/search?q=gumboro', other);
    await app.diContainer.resolve('queryLog').flush();
    await app.diContainer.resolve('eventsRuntime').handler()({
      id: randomUUID(),
      type: 'user.deleted.v1',
      version: 1,
      occurredAt: new Date().toISOString(),
      source: 'auth-service',
      correlationId: 'c',
      data: { userId: other, deletedByUserId: null },
    });
    expect(await db.searchQueryLog.count({ where: { userId: other } })).toBe(0);

    const admin = staff(['search.admin']);
    // India days, `to` included (the admin panel's date range).
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const a = await call(app, 'GET', `/admin/search/analytics?from=${today}&to=${today}`, admin);
    expect(a.statusCode).toBe(200);
    expect(
      data<{ searches: number; topQueries: { query: string }[] }>(a).searches,
    ).toBeGreaterThanOrEqual(4);
  });
});
