import type { AuthUser } from '@farmx/common/types';
import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../../src/app.js';

const ENV = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/farmx_test',
};
const caller = {
  id: '01900000-0000-7000-8000-000000000001',
  sessionId: 's',
  jti: 'j',
  userType: 'INTERNAL',
  roles: ['super_admin'],
  scope: 'full',
  expiresAt: 4_102_444_800,
} as unknown as AuthUser;
const NOVEMBER = {
  gte: new Date('2026-10-31T18:30:00.000Z'),
  lt: new Date('2026-11-30T18:30:00.000Z'),
};

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function build(options: { allowed?: boolean; cached?: string; redisDown?: boolean } = {}) {
  app = await buildApp(ENV);
  const repo = {
    salesGroups: vi.fn(() =>
      Promise.resolve([
        {
          date: '2026-11-30',
          status: 'DELIVERED',
          method: 'ONLINE',
          paid: true,
          orders: 1,
          gmv: '10.00',
        },
      ]),
    ),
    topCustomers: vi.fn(() => Promise.resolve([])),
    adminList: vi.fn(() =>
      Promise.resolve({
        items: [
          {
            id: 'o1',
            userId: 'u1',
            farmId: 'f1',
            lines: [],
            grandTotal: { toFixed: () => '5.00' },
          },
          {
            id: 'o2',
            userId: 'u2',
            farmId: 'f2',
            lines: [],
            grandTotal: { toFixed: () => '5.00' },
          },
        ],
        nextCursor: null,
        limit: 20,
      }),
    ),
  };
  const set = vi.fn(() => Promise.resolve('OK'));
  const down = () => Promise.reject(new Error('down'));
  app.diContainer.register({
    tokenVerifier: asValue(() => Promise.resolve(caller)),
    accessClient: asValue({
      hasPermission: () => Promise.resolve(options.allowed ?? true),
    } as never),
    ordersRepository: asValue(repo as never),
    projectionsRepository: asValue({
      farmNames: (ids: string[]) => Promise.resolve(new Map([[ids[0], 'Sunrise Farm']])),
    } as never),
    redis: asValue(
      (options.redisDown === true
        ? { get: down, set: down }
        : { get: () => Promise.resolve(options.cached ?? null), set }) as never,
    ),
  });
  const get = (url: string, headers: Record<string, string> = { authorization: 'Bearer t' }) =>
    app!.inject({ method: 'GET', url, headers });
  return { get, repo, set };
}

const URL = '/admin/orders/reports/sales';
const RANGE = '?from=2026-11-01&to=2026-11-30';

describe('GET /admin/orders/reports/sales', () => {
  it('builds the report and caches it for 60 s', async () => {
    const t = await build();
    const res = await t.get(URL + RANGE);
    expect(res.statusCode).toBe(200);
    const { data } = res.json<{ data: { totals: object; byDay: object[] } }>();
    expect(data.totals).toEqual({ orders: 1, gmv: '10.00', cancelled: 0, failed: 0 });
    expect(data.byDay).toHaveLength(30);
    expect(data.byDay.at(-1)).toEqual({ date: '2026-11-30', orders: 1, gmv: '10.00' });
    expect(t.repo.salesGroups).toHaveBeenCalledWith(NOVEMBER);
    expect(t.repo.topCustomers).toHaveBeenCalledWith(NOVEMBER, 10);
    expect(t.set).toHaveBeenCalledWith(expect.any(String), JSON.stringify(data), 'EX', 60);
  });

  it('answers from the cache without touching the database', async () => {
    const t = await build({ cached: '{"totals":{"orders":7}}' });
    expect((await t.get(URL + RANGE)).json()).toMatchObject({ data: { totals: { orders: 7 } } });
    expect(t.repo.salesGroups).not.toHaveBeenCalled();
  });

  it('works without Redis', async () => {
    const t = await build({ redisDown: true });
    expect((await t.get(URL + RANGE)).statusCode).toBe(200);
  });

  it('401 without a token, 403 without orders.view', async () => {
    const t = await build({ allowed: false });
    expect((await t.get(URL + RANGE, {})).statusCode).toBe(401);
    expect((await t.get(URL + RANGE)).statusCode).toBe(403);
  });

  it.each([
    '',
    '?from=2026-11-01',
    '?from=2026-11-30&to=2026-11-01',
    '?from=2026-01-01&to=2026-12-31',
  ])('422: %s', async (query) => {
    const t = await build();
    expect((await t.get(URL + query)).statusCode).toBe(422);
    expect(t.repo.salesGroups).not.toHaveBeenCalled();
  });
});

describe('GET /admin/orders', () => {
  it('shows who ordered; a farm that is not known yet has no name', async () => {
    const t = await build();
    const { data } = (await t.get('/admin/orders')).json<{ data: object[] }>();
    expect(data).toMatchObject([
      { id: 'o1', userId: 'u1', farmId: 'f1', farmName: 'Sunrise Farm' },
      { id: 'o2', userId: 'u2', farmId: 'f2', farmName: null },
    ]);
  });
});
