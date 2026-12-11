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

const SLA_ROWS = [
  { enteredAt: new Date('2026-11-02T04:30:00Z'), decidedAt: new Date('2026-11-02T06:30:00Z') },
  { enteredAt: new Date('2026-11-02T04:30:00Z'), decidedAt: null },
];
const SLA_DATA = {
  from: '2026-11-01',
  to: '2026-11-30',
  slaMinutes: 540,
  entered: 2,
  inSla: 1,
  missed: 1,
  inSlaPct: 50,
  open: 1,
  overdue: 1,
  oldestOpenAt: '2026-11-02T04:30:00.000Z',
  asOf: expect.any(String) as unknown,
};
const sla = (url: string, repo: string, method: string): Case => ({
  url: `${url}?${RANGE}`,
  permission: 'wallet.view',
  repo,
  method,
  returns: SLA_ROWS,
  data: SLA_DATA,
  args: [NOVEMBER.gte, NOVEMBER.lt],
  range: true,
});

const CASES: Case[] = [
  sla('/admin/wallet/adjustments/sla', 'adjustmentsRepository', 'slaRows'),
  sla('/admin/membership/programs/sla', 'membershipRepository', 'programSlaRows'),
  sla('/admin/referrals/sla', 'referralsRepository', 'holdSlaRows'),
  {
    url: `/admin/wallet/adjustments/stats?${RANGE}`,
    permission: 'wallet.view',
    repo: 'adjustmentsRepository',
    method: 'stats',
    returns: [
      { status: 'POSTED', ledger: 'WALLET', count: 2 },
      { status: 'PENDING_APPROVAL', ledger: 'POINTS', count: 1 },
    ],
    data: {
      from: '2026-11-01',
      to: '2026-11-30',
      total: 3,
      byStatus: { POSTED: 2, PENDING_APPROVAL: 1 },
      byLedger: { WALLET: 2, POINTS: 1 },
    },
    args: [NOVEMBER],
    range: true,
  },
  {
    url: `/admin/referrals/stats?${RANGE}`,
    permission: 'wallet.view',
    repo: 'referralsRepository',
    method: 'adminStats',
    returns: [
      {
        status: 'REWARDED',
        _count: { _all: 2 },
        _sum: { rewardPoints: 4000n, rewardValuePaise: 40_000n },
      },
      {
        status: 'ON_HOLD',
        _count: { _all: 1 },
        _sum: { rewardPoints: null, rewardValuePaise: null },
      },
    ],
    data: {
      from: '2026-11-01',
      to: '2026-11-30',
      total: 3,
      byStatus: { REWARDED: 2, ON_HOLD: 1 },
      rewardedPoints: 4000,
      rewardedValuePaise: 40_000,
    },
    args: [NOVEMBER],
    range: true,
  },
  {
    url: '/admin/wallet/points/journals?userId=01900000-0000-7000-8000-000000000005&kind=EARN&limit=20',
    permission: 'wallet.view',
    repo: 'rewardsRepository',
    method: 'allJournals',
    returns: {
      items: [
        {
          id: '01900000-0000-7000-8000-000000000006',
          journalNo: 'PJ-261121-0A1B2C3D',
          kind: 'EARN',
          idempotencyKey: 'earn:1',
          userId: '01900000-0000-7000-8000-000000000005',
          points: 120n,
          deltaPts: 120n,
          refType: 'ORDER',
          refId: '01900000-0000-7000-8000-000000000007',
          title: 'Order delivered',
          subtitle: null,
          metadata: null,
          availableAfter: 120n,
          pendingAfter: 0n,
          debtAfter: 0n,
          createdBy: null,
          createdAt: '2026-11-21T00:00:00.000Z',
        },
      ],
      nextCursor: null,
      limit: 20,
    },
    data: [
      {
        id: '01900000-0000-7000-8000-000000000006',
        journalNo: 'PJ-261121-0A1B2C3D',
        kind: 'EARN',
        userId: '01900000-0000-7000-8000-000000000005',
        points: 120,
        deltaPts: 120,
        refType: 'ORDER',
        refId: '01900000-0000-7000-8000-000000000007',
        title: 'Order delivered',
        subtitle: null,
        availableAfter: 120,
        pendingAfter: 0,
        debtAfter: 0,
        createdAt: '2026-11-21T00:00:00.000Z',
      },
    ],
    args: [{ userId: '01900000-0000-7000-8000-000000000005', kind: 'EARN', limit: 20 }],
    bad: ['?kind=NOPE', '?userId=abc', '?limit=101'],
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
