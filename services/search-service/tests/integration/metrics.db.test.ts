import { randomUUID } from 'node:crypto';

import type { EventEnvelope } from '@farmx/infra/events';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, data, fakeOpenSearch, staff } from './harness.js';

const d = DB_URL === undefined ? describe.skip : describe;

d('search metrics on a real Postgres (D-76 #10, #11)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp({ openSearch: fakeOpenSearch() });
  });
  afterAll(async () => {
    await app.close();
  });

  it('search-to-fill: same customer, paid, placed within 24 h; events in any order; customers only', async () => {
    // A random far-future day, so reruns and other tests never share the range.
    const day = new Date(Date.UTC(2040, 0, 1) + Math.floor(Math.random() * 15_000) * 86_400_000);
    const at = (h: number) => new Date(day.getTime() + h * 3_600_000);
    const [u1, u2, u3] = [randomUUID(), randomUUID(), randomUUID()];
    const [o1, o2, o3] = [randomUUID(), randomUUID(), randomUUID()];
    const handlers = app.diContainer.resolve('searchEventHandlers');
    const deliver = (
      type: 'order.placed.v1' | 'order.paid.v1',
      occurredAt: Date,
      payload: object,
    ) =>
      app.diContainer.resolve('runInTransaction')((tx) =>
        handlers[type]!(
          {
            id: randomUUID(),
            type,
            occurredAt: occurredAt.toISOString(),
            data: payload,
          } as unknown as EventEnvelope,
          tx,
        ),
      );
    await deliver('order.placed.v1', at(3), { orderId: o1, userId: u1 });
    await deliver('order.paid.v1', at(4), { orderId: o1 });
    await deliver('order.placed.v1', at(11), { orderId: o2, userId: u2 }); // never paid
    await deliver('order.paid.v1', at(41), { orderId: o3 }); // paid arrives first
    await deliver('order.placed.v1', at(40), { orderId: o3, userId: u3 }); // > 24 h after its search
    const db = app.diContainer.resolve('db');
    expect(await db.searchUserOrder.findUnique({ where: { orderId: o3 } })).toMatchObject({
      userId: u3,
      paid: true,
    });

    const log = (
      h: number,
      userId: string | null,
      callerType: 'CUSTOMER' | 'ANON' | 'STAFF',
      resultCount: number,
      query: string,
    ) => ({
      userId,
      callerType,
      query,
      types: ['products'],
      mode: 'KEYWORD' as const,
      resultCount,
      tookMs: 10,
      degraded: false,
      createdAt: at(h),
    });
    await app.diContainer
      .resolve('searchRepository')
      .insertLogs([
        log(1, u1, 'CUSTOMER', 5, 'enrofloxacin'),
        log(2, u1, 'CUSTOMER', 0, `it zero ${u1.slice(0, 8)}`),
        log(10, u2, 'CUSTOMER', 3, 'gumboro'),
        log(12, u3, 'CUSTOMER', 2, 'coccidiosis'),
        log(13, null, 'ANON', 0, 'anon query'),
        log(14, randomUUID(), 'STAFF', 0, 'staff query'),
      ]);

    const date = day.toISOString().slice(0, 10);
    const url = `/admin/search/metrics?from=${date}&to=${date}`;
    const res = await call(app, 'GET', url, staff(['catalogue.view']));
    expect(res.statusCode).toBe(200);
    const body = data<{
      metrics: { key: string; value: number | null; available: boolean }[];
      zeroTerms: { query: string; searches: number }[];
    }>(res);
    const m = (k: string) => body.metrics.find((x) => x.key === k);
    expect(m('customerSearches')?.value).toBe(4);
    expect(m('searchToFill')?.value).toBe(50);
    expect(m('zeroResults')?.value).toBe(25);
    expect(m('zeroInStock')).toMatchObject({ available: false, value: null });
    expect(body.zeroTerms).toEqual([{ query: `it zero ${u1.slice(0, 8)}`, searches: 1 }]);
    expect((await call(app, 'GET', url, staff([]))).statusCode).toBe(403);
  });

  it('retention drops orders placed more than 92 days ago, keeps rows still waiting for placed', async () => {
    const [old, waiting] = [randomUUID(), randomUUID()];
    const repo = app.diContainer.resolve('searchRepository');
    await repo.upsertUserOrders([
      {
        orderId: old,
        userId: randomUUID(),
        placedAt: new Date('2020-01-01T00:00:00Z'),
        paid: true,
      },
    ]);
    await app.diContainer.resolve('runInTransaction')((tx) => repo.orderPaid(tx, waiting));
    await repo.purgeUserOrders(92);
    const db = app.diContainer.resolve('db');
    expect(await db.searchUserOrder.findUnique({ where: { orderId: old } })).toBeNull();
    expect(await db.searchUserOrder.findUnique({ where: { orderId: waiting } })).not.toBeNull();
  });
});
