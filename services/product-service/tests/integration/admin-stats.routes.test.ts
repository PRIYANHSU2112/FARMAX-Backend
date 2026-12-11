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

// D-76 #74: Mon 2 Nov 10:00 IST in, decided 2 h later; a second one still open (overdue now).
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

const CASES: Case[] = [
  {
    url: `/admin/catalog/products/sla?${RANGE}`,
    permission: 'catalogue.manage',
    repo: 'productsRepository',
    method: 'reviewSlaRows',
    returns: SLA_ROWS,
    data: SLA_DATA,
    args: [NOVEMBER.gte, NOVEMBER.lt],
    range: true,
  },
  {
    url: `/admin/catalog/reviews/sla?${RANGE}`,
    permission: 'reviews.view',
    repo: 'reviewsRepository',
    method: 'moderationSlaRows',
    returns: SLA_ROWS,
    data: SLA_DATA,
    args: [NOVEMBER.gte, NOVEMBER.lt],
    range: true,
  },
  {
    url: `/admin/catalog/reviews/reports/sla?${RANGE}`,
    permission: 'reviews.view',
    repo: 'reviewsRepository',
    method: 'reportSlaRows',
    returns: SLA_ROWS,
    data: SLA_DATA,
    args: [NOVEMBER.gte, NOVEMBER.lt],
    range: true,
  },
  {
    url: '/admin/catalog/products/stats',
    permission: 'catalogue.manage',
    repo: 'productsRepository',
    method: 'adminStats',
    returns: { total: 3, byStatus: { PUBLISHED: 2, DRAFT: 1 }, active: 3, featured: 1 },
    data: { total: 3, byStatus: { PUBLISHED: 2, DRAFT: 1 }, active: 3, featured: 1 },
  },
  {
    url: '/admin/catalog/products/variants?q=vac&limit=20',
    permission: 'catalogue.manage',
    repo: 'productsRepository',
    method: 'adminVariants',
    returns: {
      items: [
        {
          ...{
            id: 'v1',
            productId: 'p1',
            sku: 'SKU-1',
            barcode: null,
            name: '500 ml',
            packSize: '500',
            packUnitId: 'u1',
            unitsPerPack: 1,
            mrp: '1250.00',
            hsnCode: null,
            gstRate: '12',
            isDefault: true,
            isActive: true,
            version: 1,
            updatedAt: '2026-11-30T00:00:00.000Z',
          },
          product: {
            name: 'Vaccine',
            productCode: 'P-1',
            status: 'PUBLISHED',
            categoryId: 'c1',
            brandId: 'b1',
            brandName: 'B',
          },
          price: {
            sellingPrice: '1180.00',
            currency: 'INR',
            effectiveFrom: '2026-11-01T00:00:00.000Z',
          },
        },
        {
          ...{
            id: 'v1',
            productId: 'p1',
            sku: 'SKU-1',
            barcode: null,
            name: '500 ml',
            packSize: '500',
            packUnitId: 'u1',
            unitsPerPack: 1,
            mrp: '1250.00',
            hsnCode: null,
            gstRate: '12',
            isDefault: true,
            isActive: true,
            version: 1,
            updatedAt: '2026-11-30T00:00:00.000Z',
          },
          id: 'v2',
          gstRate: null,
          product: {
            name: 'Vaccine',
            productCode: 'P-1',
            status: 'PUBLISHED',
            categoryId: 'c1',
            brandId: 'b1',
            brandName: 'B',
          },
          price: null,
        },
      ],
      nextCursor: null,
      limit: 20,
    },
    data: [
      {
        ...{
          id: 'v1',
          productId: 'p1',
          sku: 'SKU-1',
          barcode: null,
          name: '500 ml',
          packSize: '500',
          packUnitId: 'u1',
          unitsPerPack: 1,
          mrp: '1250.00',
          hsnCode: null,
          gstRate: '12',
          isDefault: true,
          isActive: true,
          version: 1,
          updatedAt: '2026-11-30T00:00:00.000Z',
        },
        productName: 'Vaccine',
        productCode: 'P-1',
        productStatus: 'PUBLISHED',
        categoryId: 'c1',
        brandId: 'b1',
        brandName: 'B',
        sellingPrice: '1180.00',
        currency: 'INR',
        priceEffectiveFrom: '2026-11-01T00:00:00.000Z',
      },
      {
        ...{
          id: 'v1',
          productId: 'p1',
          sku: 'SKU-1',
          barcode: null,
          name: '500 ml',
          packSize: '500',
          packUnitId: 'u1',
          unitsPerPack: 1,
          mrp: '1250.00',
          hsnCode: null,
          gstRate: '12',
          isDefault: true,
          isActive: true,
          version: 1,
          updatedAt: '2026-11-30T00:00:00.000Z',
        },
        id: 'v2',
        gstRate: null,
        productName: 'Vaccine',
        productCode: 'P-1',
        productStatus: 'PUBLISHED',
        categoryId: 'c1',
        brandId: 'b1',
        brandName: 'B',
        sellingPrice: null,
        currency: 'INR',
        priceEffectiveFrom: null,
      },
    ],
    bad: [
      '?q=x',
      '?ids=abc',
      '?limit=101',
      `?ids=${Array.from({ length: 101 }, (_, i) => `01900000-0000-7000-8000-${String(i).padStart(12, '0')}`).join(',')}`,
    ],
  },
  {
    url: `/admin/catalog/reviews/stats?${RANGE}`,
    permission: 'reviews.view',
    repo: 'reviewsRepository',
    method: 'adminStats',
    returns: [
      { status: 'PUBLISHED', count: 3, ratingSum: 13, openReports: 1 },
      { status: 'PENDING', count: 1, ratingSum: 4, openReports: 0 },
    ],
    data: {
      from: '2026-11-01',
      to: '2026-11-30',
      total: 4,
      byStatus: { PUBLISHED: 3, PENDING: 1 },
      averageRating: '4.25',
      openReports: 1,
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
