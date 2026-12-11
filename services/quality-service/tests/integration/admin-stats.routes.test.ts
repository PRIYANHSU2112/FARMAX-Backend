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
    // D-76 #74: Mon 2 Nov 10:00 IST in, decided 2 h later; a second one still open (overdue now).
    url: `/admin/quality/coas/sla?${RANGE}`,
    permission: 'quality.view',
    repo: 'coasRepository',
    method: 'slaRows',
    returns: [
      { enteredAt: new Date('2026-11-02T04:30:00Z'), decidedAt: new Date('2026-11-02T06:30:00Z') },
      { enteredAt: new Date('2026-11-02T04:30:00Z'), decidedAt: null },
    ],
    data: {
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
    },
    args: [NOVEMBER.gte, NOVEMBER.lt],
    range: true,
  },
  {
    url: `/admin/quality/coas/stats?${RANGE}`,
    permission: 'quality.view',
    repo: 'coasRepository',
    method: 'stats',
    returns: [
      { status: 'APPROVED', verdict: 'PASS', count: 4 },
      { status: 'LINKED', verdict: 'PENDING', count: 2 },
      { status: 'REJECTED', verdict: 'FAIL', count: 1 },
    ],
    data: {
      from: '2026-11-01',
      to: '2026-11-30',
      total: 7,
      byStatus: { APPROVED: 4, LINKED: 2, REJECTED: 1 },
      byVerdict: { PASS: 4, PENDING: 2, FAIL: 1 },
    },
    args: [NOVEMBER],
    range: true,
  },
  {
    url: '/admin/quality/decisions?kind=RECALL&status=PARTIAL&limit=1',
    permission: 'quality.view',
    repo: 'releaseRepository',
    method: 'search',
    returns: [
      {
        id: '01900000-0000-7000-8000-000000000002',
        decisionNo: 'QD-2026-0007',
        batchId: '01900000-0000-7000-8000-000000000003',
        kind: 'RECALL',
        status: 'PARTIAL',
        remarks: 'Failed potency',
        decidedBy: '01900000-0000-7000-8000-000000000004',
        decidedAt: new Date('2026-11-25T10:00:00Z'),
        completedAt: null,
        warehousesTotal: 2,
        warehousesDone: 1,
        warehousesFailed: 1,
      },
      {
        id: '01900000-0000-7000-8000-000000000001',
        decisionNo: 'QD-2026-0006',
        batchId: '01900000-0000-7000-8000-000000000005',
        kind: 'RECALL',
        status: 'PARTIAL',
        remarks: 'x',
        decidedBy: '01900000-0000-7000-8000-000000000004',
        decidedAt: new Date('2026-11-24T10:00:00Z'),
        completedAt: null,
        warehousesTotal: 1,
        warehousesDone: 0,
        warehousesFailed: 1,
      },
    ],
    data: [
      {
        id: '01900000-0000-7000-8000-000000000002',
        decisionNo: 'QD-2026-0007',
        batchId: '01900000-0000-7000-8000-000000000003',
        batchNo: 'B2408',
        kind: 'RECALL',
        status: 'PARTIAL',
        remarks: 'Failed potency',
        decidedBy: '01900000-0000-7000-8000-000000000004',
        decidedAt: '2026-11-25T10:00:00.000Z',
        completedAt: null,
        warehousesTotal: 2,
        warehousesDone: 1,
        warehousesFailed: 1,
      },
    ],
    bad: ['?kind=NOPE', '?status=NOPE', '?batchId=abc', '?limit=101'],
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
    accessClient: asValue({
      grants: () => Promise.resolve({ permissions: allowed ? [c.permission] : [], warehouses: {} }),
    } as never),
    [c.repo]: asValue({ [c.method]: fake } as never),
    projectionsService: asValue({
      batches: () =>
        Promise.resolve(new Map([['01900000-0000-7000-8000-000000000003', { batchNo: 'B2408' }]])),
    } as never),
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

describe('warehouse panel', () => {
  it('has neither route', async () => {
    const app2 = await buildApp(ENV);
    expect(app2.hasRoute({ method: 'GET', url: '/admin/quality/decisions' })).toBe(true);
    expect(app2.hasRoute({ method: 'GET', url: '/quality/decisions' })).toBe(false);
    expect(app2.hasRoute({ method: 'GET', url: '/admin/quality/coas/stats' })).toBe(true);
    expect(app2.hasRoute({ method: 'GET', url: '/quality/coas/stats' })).toBe(false);
    await app2.close();
  });
});
