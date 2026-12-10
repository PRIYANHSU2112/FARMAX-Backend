import { istMonth } from '@farmx/common/metrics';
import { istToday } from '@farmx/common/stats';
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
  roles: ['finance'],
  scope: 'full',
  expiresAt: 4_102_444_800,
} as unknown as AuthUser;

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function build(allowed = true) {
  app = await buildApp(ENV);
  const repo = {
    gmvDays: vi.fn(() =>
      Promise.resolve([
        {
          date: '2026-11-30',
          channel: 'APP',
          orders: 2,
          gmv: '1000.50',
          priceChecked: 2,
          priceOk: 2,
        },
      ]),
    ),
  };
  const getOrSet = vi.fn((_key: string, _ttl: number, load: () => Promise<unknown>) => load());
  const hasPermission = vi.fn(() => Promise.resolve(allowed));
  app.diContainer.register({
    tokenVerifier: asValue(() => Promise.resolve(caller)),
    accessClient: asValue({ hasPermission } as never),
    ordersRepository: asValue(repo as never),
    cache: asValue({ getOrSet } as never),
  });
  const get = (url: string, headers: Record<string, string> = { authorization: 'Bearer t' }) =>
    app!.inject({ method: 'GET', url, headers });
  return { get, repo, getOrSet, hasPermission };
}

describe('GET /admin/orders/metrics/marketplace', () => {
  const URL = '/admin/orders/metrics/marketplace?from=2026-11-01&to=2026-11-30';

  it('reads the range and the period before in one query, cached 1 h when past', async () => {
    const t = await build();
    const res = await t.get(URL);
    expect(res.statusCode).toBe(200);
    const { data } = res.json<{ data: { metrics: { key: string; value: number }[] } }>();
    expect(data.metrics.map((m) => [m.key, m.value])).toEqual([
      ['gmv', 1000.5],
      ['orders', 2],
      ['aov', 500.25],
      ['k1', 100],
    ]);
    // 2026-10-02 … 2026-11-30 in India time.
    expect(t.repo.gmvDays).toHaveBeenCalledWith({
      gte: new Date('2026-10-01T18:30:00.000Z'),
      lt: new Date('2026-11-30T18:30:00.000Z'),
    });
    expect(t.getOrSet).toHaveBeenCalledWith(
      expect.stringContaining('marketplace'),
      3600,
      expect.any(Function),
    );
    expect(t.hasPermission).toHaveBeenCalledWith(caller.id, 'reports.view');
  });

  it('a range ending today is real-time: cached 60 s', async () => {
    const t = await build();
    const today = istToday();
    expect(
      (await t.get(`/admin/orders/metrics/marketplace?from=${today}&to=${today}`)).statusCode,
    ).toBe(200);
    expect(t.getOrSet).toHaveBeenCalledWith(expect.any(String), 60, expect.any(Function));
  });

  it('401 without a token, 403 without reports.view, 422 without a range', async () => {
    const t = await build(false);
    expect((await t.get(URL, {})).statusCode).toBe(401);
    expect((await t.get(URL)).statusCode).toBe(403);
    const ok = await build();
    expect((await ok.get('/admin/orders/metrics/marketplace')).statusCode).toBe(422);
    expect(ok.repo.gmvDays).not.toHaveBeenCalled();
  });
});

describe('GET /admin/orders/metrics/growth', () => {
  it('defaults to this month and reads 13 months', async () => {
    const t = await build();
    const res = await t.get('/admin/orders/metrics/growth');
    expect(res.statusCode).toBe(200);
    const { data } = res.json<{ data: { month: string; byMonth: unknown[] } }>();
    expect(data.month).toBe(istMonth());
    expect(data.byMonth).toHaveLength(13);
    expect(t.getOrSet).toHaveBeenCalledWith(expect.any(String), 60, expect.any(Function));
  });

  it('a past month: whole months, cached 1 h', async () => {
    const t = await build();
    const res = await t.get('/admin/orders/metrics/growth?month=2026-11');
    expect(res.json<{ data: { throughDay: null } }>().data.throughDay).toBeNull();
    expect(t.repo.gmvDays).toHaveBeenCalledWith({
      gte: new Date('2025-10-31T18:30:00.000Z'),
      lt: new Date('2026-11-30T18:30:00.000Z'),
    });
    expect(t.getOrSet).toHaveBeenCalledWith(expect.any(String), 3600, expect.any(Function));
  });

  it.each(['?month=2026-13', '?month=2099-01', '?month=2020-01'])('422: %s', async (q) => {
    const t = await build();
    expect((await t.get(`/admin/orders/metrics/growth${q}`)).statusCode).toBe(422);
    expect(t.repo.gmvDays).not.toHaveBeenCalled();
  });
});
