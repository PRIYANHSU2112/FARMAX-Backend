import type { AuthUser } from '@farmx/common/types';
import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../../src/app.js';

const ENV = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/farmx_test',
} as NodeJS.ProcessEnv;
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
const sla = (
  url: string,
  permission: string,
  repo: string,
  method: string,
  data = SLA_DATA,
): Case => ({
  url: `${url}?${RANGE}`,
  permission,
  repo,
  method,
  returns: SLA_ROWS,
  data,
  args: [NOVEMBER.gte, NOVEMBER.lt],
  range: true,
});

const CASES: Case[] = [
  // Duplicate review: clock hours (REVIEW_SLA_HOURS default 4).
  sla('/admin/farms/review-queue/sla', 'customers.verify', 'reviewRepository', 'slaRows', {
    ...SLA_DATA,
    slaMinutes: 240,
  }),
  sla('/admin/farms/kyc/sla', 'customers.view', 'kycRepository', 'slaRows'),
  sla('/admin/farms/invoice-names/sla', 'customers.view', 'farmsRepository', 'invoiceNameSlaRows'),
  sla('/admin/farms/content/sla', 'content.view', 'contentRepository', 'reviewSlaRows'),
  {
    url: `/admin/farms/content/stats?${RANGE}`,
    permission: 'content.view',
    repo: 'contentRepository',
    method: 'adminStats',
    returns: [
      { status: 'PUBLISHED', kind: 'NEWS', count: 2 },
      { status: 'DRAFT', kind: 'NEWS', count: 1 },
      { status: 'PUBLISHED', kind: 'ALERT', count: 1 },
    ],
    data: {
      from: '2026-11-01',
      to: '2026-11-30',
      total: 4,
      byStatus: { PUBLISHED: 3, DRAFT: 1 },
      byKind: { NEWS: 3, ALERT: 1 },
    },
    args: [NOVEMBER],
    range: true,
  },
  {
    url: '/admin/farms/lookup?ids=01900000-0000-7000-8000-000000000001,01900000-0000-7000-8000-000000000002',
    permission: 'customers.view',
    repo: 'farmsRepository',
    method: 'names',
    returns: [
      {
        id: '01900000-0000-7000-8000-000000000001',
        farmCode: 'AP-1',
        name: 'Farm',
        ownerId: 'o1',
        ownerName: 'Ravi',
      },
    ],
    data: [
      {
        id: '01900000-0000-7000-8000-000000000001',
        farmCode: 'AP-1',
        name: 'Farm',
        ownerId: 'o1',
        ownerName: 'Ravi',
      },
    ],
    args: [['01900000-0000-7000-8000-000000000001', '01900000-0000-7000-8000-000000000002']],
    bad: [
      '',
      '?ids=abc',
      `?ids=${Array.from({ length: 101 }, (_, i) => `01900000-0000-7000-8000-${String(i).padStart(12, '0')}`).join(',')}`,
    ],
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
