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
    url: '/admin/vet/vets/stats',
    permission: 'vets.view',
    repo: 'vetsRepository',
    method: 'stats',
    returns: {
      rows: [
        { status: 'ACTIVE', kind: 'FREELANCE', count: 2 },
        { status: 'BLOCKED', kind: 'WAREHOUSE', count: 1 },
      ],
      unverified: 1,
    },
    data: {
      total: 3,
      byStatus: { ACTIVE: 2, BLOCKED: 1 },
      byKind: { FREELANCE: 2, WAREHOUSE: 1 },
      unverified: 1,
    },
    args: [undefined],
  },
  {
    url: `/admin/vet/consultations/stats?${RANGE}`,
    permission: 'vets.view',
    repo: 'consultationsRepository',
    method: 'stats',
    returns: [
      { status: 'COMPLETED', mode: 'VOICE', count: 3 },
      { status: 'COMPLETED', mode: 'CHAT', count: 1 },
      { status: 'BOOKED', mode: 'CHAT', count: 2 },
    ],
    data: {
      from: '2026-11-01',
      to: '2026-11-30',
      total: 6,
      byStatus: { COMPLETED: 4, BOOKED: 2 },
      byMode: { VOICE: 3, CHAT: 3 },
    },
    args: [NOVEMBER, undefined],
    range: true,
  },
  {
    url: `/admin/vet/prescriptions/stats?${RANGE}`,
    permission: 'vets.view',
    repo: 'prescriptionsRepository',
    method: 'stats',
    returns: [
      { status: 'ACTIVE', antimicrobial: true, count: 2 },
      { status: 'ACTIVE', antimicrobial: false, count: 3 },
      { status: 'EXPIRED', antimicrobial: true, count: 1 },
    ],
    data: {
      from: '2026-11-01',
      to: '2026-11-30',
      total: 6,
      byStatus: { ACTIVE: 5, EXPIRED: 1 },
      antimicrobial: 3,
    },
    args: [NOVEMBER, undefined],
    range: true,
  },
  {
    url: `/admin/vet/lab-bookings/stats?${RANGE}`,
    permission: 'vets.labs',
    repo: 'labsRepository',
    method: 'stats',
    returns: [
      { status: 'TESTING', count: 2 },
      { status: 'COMPLETED', count: 4 },
    ],
    data: {
      from: '2026-11-01',
      to: '2026-11-30',
      total: 6,
      byStatus: { TESTING: 2, COMPLETED: 4 },
    },
    args: [NOVEMBER],
    range: true,
  },
  {
    url: `/admin/vet/reviews/stats?${RANGE}`,
    permission: 'vets.manage',
    repo: 'reviewsRepository',
    method: 'stats',
    returns: [
      { rating: 1, visible: 0, hidden: 2 },
      { rating: 4, visible: 1, hidden: 0 },
      { rating: 5, visible: 2, hidden: 1 },
    ],
    data: {
      from: '2026-11-01',
      to: '2026-11-30',
      total: 6,
      hidden: 3,
      averageRating: '4.67',
      byRating: { 1: 0, 4: 1, 5: 2 },
    },
    args: [NOVEMBER, undefined],
    range: true,
  },
  {
    url: '/admin/vet/repeats?status=ACTIVE&limit=20',
    permission: 'vets.view',
    repo: 'repeatsRepository',
    method: 'adminList',
    returns: [
      {
        id: '01900000-0000-7000-8000-000000000001',
        rxId: '01900000-0000-7000-8000-000000000002',
        farmId: '01900000-0000-7000-8000-000000000003',
        farmerUserId: '01900000-0000-7000-8000-000000000004',
        vetId: '01900000-0000-7000-8000-000000000005',
        everyDays: 21,
        totalCycles: 4,
        startsOn: new Date('2026-11-01T00:00:00.000Z'),
        endsOn: new Date('2027-01-03T00:00:00.000Z'),
        status: 'ACTIVE',
        statusReason: null,
        version: 2,
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
      },
    ],
    data: [
      {
        id: '01900000-0000-7000-8000-000000000001',
        rxId: '01900000-0000-7000-8000-000000000002',
        rxNo: 'RX-1',
        farmId: '01900000-0000-7000-8000-000000000003',
        farmerUserId: '01900000-0000-7000-8000-000000000004',
        vetId: '01900000-0000-7000-8000-000000000005',
        everyDays: 21,
        totalCycles: 4,
        cyclesDone: 1,
        nextDueOn: '2026-11-22',
        startsOn: '2026-11-01',
        endsOn: '2027-01-03',
        status: 'ACTIVE',
        statusReason: null,
        version: 2,
        createdAt: '2026-11-01T00:00:00.000Z',
      },
    ],
    args: [{ status: 'ACTIVE', take: 21 }],
    bad: ['?status=NOPE', '?farmId=abc', '?limit=101'],
  },
  {
    url: '/admin/vet/withdrawals?open=true&limit=20',
    permission: 'vets.view',
    repo: 'withdrawalsRepository',
    method: 'adminList',
    returns: [
      {
        id: '01900000-0000-7000-8000-000000000001',
        rxId: '01900000-0000-7000-8000-000000000002',
        rxNo: 'RX-1',
        farmId: '01900000-0000-7000-8000-000000000003',
        shedName: 'Shed 1',
        birdType: 'LAYER',
        birdCount: 500,
        productName: 'Enro 10',
        plannedStart: new Date('2026-11-01T00:00:00.000Z'),
        startedOn: null,
        durationDays: 5,
        eggDays: 7,
        meatDays: 0,
        clearanceLoggedAt: null,
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
      },
    ],
    data: [
      {
        id: '01900000-0000-7000-8000-000000000001',
        rxId: '01900000-0000-7000-8000-000000000002',
        rxNo: 'RX-1',
        farmId: '01900000-0000-7000-8000-000000000003',
        shedName: 'Shed 1',
        birdType: 'LAYER',
        birdCount: 500,
        productName: 'Enro 10',
        plannedStart: '2026-11-01',
        startedOn: null,
        durationDays: 5,
        eggDays: 7,
        meatDays: 0,
        safeEggDate: '2026-11-12',
        safeMeatDate: null,
        clearanceLoggedAt: null,
        createdAt: '2026-11-01T00:00:00.000Z',
      },
    ],
    args: [{ open: true, take: 21 }],
    bad: ['?farmId=abc', '?open=maybe', '?limit=101'],
  },
  {
    url: '/admin/vet/follow-ups?type=FIELD_VISIT&limit=20',
    permission: 'vets.view',
    repo: 'clinicalRepository',
    method: 'adminFollowUps',
    returns: [
      {
        id: '01900000-0000-7000-8000-000000000001',
        consultationId: '01900000-0000-7000-8000-000000000002',
        farmId: '01900000-0000-7000-8000-000000000003',
        vetId: '01900000-0000-7000-8000-000000000005',
        type: 'FIELD_VISIT',
        status: 'CONFIRMED',
        dueDate: new Date('2026-12-01T00:00:00.000Z'),
        condition: null,
        note: null,
        labTestName: null,
        decidedAt: null,
        version: 1,
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
      },
    ],
    data: [
      {
        id: '01900000-0000-7000-8000-000000000001',
        consultationId: '01900000-0000-7000-8000-000000000002',
        consultNo: 'VC-1',
        farmId: '01900000-0000-7000-8000-000000000003',
        vetId: '01900000-0000-7000-8000-000000000005',
        vetName: 'Dr Rao',
        type: 'FIELD_VISIT',
        status: 'CONFIRMED',
        dueDate: '2026-12-01',
        condition: null,
        note: null,
        labTestName: null,
        decidedAt: null,
        version: 1,
        createdAt: '2026-11-01T00:00:00.000Z',
      },
    ],
    args: [{ type: 'FIELD_VISIT', take: 21 }],
    bad: ['?type=NOPE', '?status=NOPE', '?vetId=abc', '?limit=101'],
  },
];

/** What the lists read besides their own table. */
const HELPER_METHODS: Record<string, object> = {
  repeatsRepository: {
    cyclesOf: () =>
      Promise.resolve([
        {
          planId: '01900000-0000-7000-8000-000000000001',
          status: 'DELIVERED',
          dueOn: new Date('2026-11-01T00:00:00Z'),
        },
        {
          planId: '01900000-0000-7000-8000-000000000001',
          status: 'SCHEDULED',
          dueOn: new Date('2026-12-13T00:00:00Z'),
        },
        {
          planId: '01900000-0000-7000-8000-000000000001',
          status: 'SCHEDULED',
          dueOn: new Date('2026-11-22T00:00:00Z'),
        },
      ]),
  },
  withdrawalsRepository: { doseDates: () => Promise.resolve(new Map()) },
};
const HELPERS = {
  prescriptionsRepository: asValue({
    rxNos: () => Promise.resolve(new Map([['01900000-0000-7000-8000-000000000002', 'RX-1']])),
  } as never),
  consultationsRepository: asValue({
    consultNos: () => Promise.resolve(new Map([['01900000-0000-7000-8000-000000000002', 'VC-1']])),
  } as never),
  vetsRepository: asValue({
    briefs: () => Promise.resolve([{ id: '01900000-0000-7000-8000-000000000005', name: 'Dr Rao' }]),
    idsOfNodes: () => Promise.resolve([{ id: '01900000-0000-7000-8000-000000000005' }]),
  } as never),
};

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
    ...HELPERS,
    [c.repo]: asValue({ ...HELPER_METHODS[c.repo], [c.method]: fake } as never),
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

describe('a warehouse-scoped caller', () => {
  const WAREHOUSE = '01900000-0000-7000-8000-000000000009';
  const VET = '01900000-0000-7000-8000-000000000005';

  async function scoped(repo: string, method: string, returns: unknown) {
    const c = { repo, method, returns, permission: '', url: '', data: null } as Case;
    const t = await build(c);
    app!.diContainer.register({
      accessClient: asValue({
        grants: () =>
          Promise.resolve({
            permissions: [],
            warehouses: { [WAREHOUSE]: ['vets.view', 'vets.manage'] },
          }),
      } as never),
    });
    return t;
  }

  it('gets the counts of the vets of that warehouse only', async () => {
    const vets = await scoped('vetsRepository', 'stats', { rows: [], unverified: 0 });
    expect((await vets.get('/admin/vet/vets/stats')).statusCode).toBe(200);
    expect(vets.fake).toHaveBeenCalledWith([WAREHOUSE]);
  });

  it.each([
    ['consultations', 'consultationsRepository'],
    ['prescriptions', 'prescriptionsRepository'],
    ['reviews', 'reviewsRepository'],
  ])('%s: stats of those vets only', async (path, repo) => {
    const t = await scoped(repo, 'stats', []);
    expect((await t.get(`/admin/vet/${path}/stats?${RANGE}`)).statusCode).toBe(200);
    expect(t.fake).toHaveBeenCalledWith(NOVEMBER, [VET]);
  });

  it.each([
    ['repeats', 'repeatsRepository', 'adminList'],
    ['follow-ups', 'clinicalRepository', 'adminFollowUps'],
  ])('%s: rows of those vets only; another vet is an empty page', async (path, repo, method) => {
    const t = await scoped(repo, method, []);
    expect((await t.get(`/admin/vet/${path}?limit=20`)).statusCode).toBe(200);
    expect(t.fake).toHaveBeenCalledWith({ vetIds: [VET], take: 21 });
    t.fake.mockClear();
    const other = await t.get(`/admin/vet/${path}?vetId=01900000-0000-7000-8000-000000000008`);
    expect(other.json<{ data: unknown }>().data).toEqual([]);
    expect(t.fake).not.toHaveBeenCalled();
  });

  it('withdrawals and lab bookings need a GLOBAL grant', async () => {
    const t = await scoped('withdrawalsRepository', 'adminList', []);
    expect((await t.get('/admin/vet/withdrawals')).statusCode).toBe(403);
    expect((await t.get(`/admin/vet/lab-bookings/stats?${RANGE}`)).statusCode).toBe(403);
  });
});
