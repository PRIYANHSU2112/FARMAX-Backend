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
    url: '/admin/promotions/stats',
    permission: 'pricing.view',
    repo: 'promotionsRepository',
    method: 'stats',
    returns: [
      { status: 'ACTIVE', kind: 'COUPON', count: 2 },
      { status: 'DRAFT', kind: 'COUPON', count: 1 },
      { status: 'ACTIVE', kind: 'COMBO', count: 1 },
    ],
    data: { total: 4, byStatus: { ACTIVE: 3, DRAFT: 1 }, byKind: { COUPON: 3, COMBO: 1 } },
  },
  {
    url: `/admin/invoices/stats?${RANGE}`,
    permission: 'invoices.view',
    repo: 'invoicesRepository',
    method: 'stats',
    returns: [
      {
        docType: 'TAX_INVOICE',
        status: 'ISSUED',
        pdfStatus: 'READY',
        count: 2,
        taxablePaise: 100_000n,
        totalTaxPaise: 18_000n,
        grandTotalPaise: 118_000n,
      },
      {
        docType: 'TAX_INVOICE',
        status: 'CREDITED',
        pdfStatus: 'READY',
        count: 1,
        taxablePaise: 50_005n,
        totalTaxPaise: 9_001n,
        grandTotalPaise: 59_006n,
      },
      {
        docType: 'CREDIT_NOTE',
        status: 'ISSUED',
        pdfStatus: 'PENDING',
        count: 1,
        taxablePaise: 50_005n,
        totalTaxPaise: 9_001n,
        grandTotalPaise: 59_006n,
      },
    ],
    data: {
      from: '2026-11-01',
      to: '2026-11-30',
      total: 4,
      byDocType: {
        TAX_INVOICE: { count: 3, taxable: '1500.05', totalTax: '270.01', grandTotal: '1770.06' },
        CREDIT_NOTE: { count: 1, taxable: '500.05', totalTax: '90.01', grandTotal: '590.06' },
      },
      byStatus: { ISSUED: 3, CREDITED: 1 },
      byPdfStatus: { READY: 3, PENDING: 1 },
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
