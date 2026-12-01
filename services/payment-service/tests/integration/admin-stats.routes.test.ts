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

interface Case {
  /** Path with a valid query. */
  url: string;
  permission: string;
  /** Fake repository method and what it returns. */
  repo: string;
  method: string;
  returns: unknown;
  /** Exact response data. */
  data: unknown;
  /** Arguments of the repository call. */
  args?: unknown[];
  /** Mandatory date range. */
  range?: true;
  /** More queries that must be refused. */
  bad?: string[];
}
const RANGE = 'from=2026-11-01&to=2026-11-30';
const NOVEMBER = {
  gte: new Date('2026-10-31T18:30:00.000Z'),
  lt: new Date('2026-11-30T18:30:00.000Z'),
};

const CASES: Case[] = [
  {
    url: `/admin/payments/stats?${RANGE}`,
    permission: 'payments.view',
    repo: 'paymentsRepository',
    method: 'adminStats',
    returns: [
      {
        status: 'CAPTURED',
        method: 'upi',
        count: 2,
        amountPaise: 3000,
        capturedPaise: 3000,
        refundedPaise: 0,
      },
      {
        status: 'REFUNDED',
        method: 'upi',
        count: 1,
        amountPaise: 500,
        capturedPaise: 500,
        refundedPaise: 500,
      },
      {
        status: 'EXPIRED',
        method: null,
        count: 1,
        amountPaise: 900,
        capturedPaise: 0,
        refundedPaise: 0,
      },
    ],
    data: {
      from: '2026-11-01',
      to: '2026-11-30',
      total: 4,
      byStatus: {
        CAPTURED: { count: 2, amountPaise: 3000 },
        REFUNDED: { count: 1, amountPaise: 500 },
        EXPIRED: { count: 1, amountPaise: 900 },
      },
      byMethod: { upi: { count: 3, amountPaise: 3500 }, UNKNOWN: { count: 1, amountPaise: 900 } },
      capturedPaise: 3500,
      refundedPaise: 500,
    },
    args: [NOVEMBER],
    range: true,
  },
  {
    url: `/admin/refunds/stats?${RANGE}`,
    permission: 'payments.view',
    repo: 'refundsRepository',
    method: 'stats',
    returns: [
      { status: 'PROCESSED', count: 2, amountPaise: 2000 },
      { status: 'FAILED_FINAL', count: 1, amountPaise: 700 },
    ],
    data: {
      from: '2026-11-01',
      to: '2026-11-30',
      total: 3,
      byStatus: {
        PROCESSED: { count: 2, amountPaise: 2000 },
        FAILED_FINAL: { count: 1, amountPaise: 700 },
      },
    },
    args: [NOVEMBER],
    range: true,
  },
];

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function build(c: Case, allowed = true) {
  app = await buildApp(ENV);
  const fake = vi.fn<(...args: unknown[]) => Promise<unknown>>(() => Promise.resolve(c.returns));
  const hasPermission = vi.fn<(user: string, key: string) => Promise<boolean>>(() =>
    Promise.resolve(allowed),
  );
  app.diContainer.register({
    tokenVerifier: asValue(() => Promise.resolve(caller)),
    accessClient: asValue({ hasPermission } as never),
    [c.repo]: asValue({ [c.method]: fake } as never),
  });
  const get = (url: string, headers: Record<string, string> = { authorization: 'Bearer t' }) =>
    app!.inject({ method: 'GET', url, headers });
  return { get, fake, hasPermission };
}

describe.each(CASES)('GET $url', (c) => {
  const path = c.url.split('?')[0] ?? '';

  it('answers the numbers of the repository', async () => {
    const t = await build(c);
    const res = await t.get(c.url);
    expect(res.statusCode).toBe(200);
    expect(res.json<{ data: unknown }>().data).toEqual(c.data);
    if (c.args !== undefined) expect(t.fake).toHaveBeenCalledWith(...c.args);
  });

  it('401 without a token, 403 without the permission of the list', async () => {
    const t = await build(c, false);
    expect((await t.get(c.url, {})).statusCode).toBe(401);
    expect((await t.get(c.url)).statusCode).toBe(403);
    expect(t.hasPermission).toHaveBeenCalledWith(caller.id, c.permission);
    expect(t.fake).not.toHaveBeenCalled();
  });

  if (c.range === true)
    it.each([
      ['no range', ''],
      ['no end', '?from=2026-11-01'],
      ['wrong order', '?from=2026-11-30&to=2026-11-01'],
      ['more than 92 days', '?from=2026-01-01&to=2026-12-31'],
      ['bad date', '?from=2026-02-30&to=2026-03-01'],
    ])('422: %s', async (_, query) => {
      const t = await build(c);
      expect((await t.get(path + query)).statusCode).toBe(422);
      expect(t.fake).not.toHaveBeenCalled();
    });

  for (const query of c.bad ?? [])
    it(`422: ${query.slice(0, 60)}`, async () => {
      const t = await build(c);
      expect((await t.get(path + query)).statusCode).toBe(422);
    });
});
