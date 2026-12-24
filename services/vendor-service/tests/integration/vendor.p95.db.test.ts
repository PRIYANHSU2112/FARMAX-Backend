import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, FakeWarehouse, call, buildTestApp, vendorMember } from './harness.js';

/**
 * D-79 P11: in-process latency of EVERY vendor-portal read of vendor-service (opt-in: VENDOR_P95=1).
 * The list comes from the Swagger spec: each GET under /vendor/ without a path parameter. Timed as the
 * vendor with the most payables on the test DB. Other services answer at once (fake), so this is
 * vendor-service's own time. Per path: warm-up, 20 calls one at a time (fails when p95 > 200 ms or a
 * call answers 5xx), 50 calls 10 in flight (printed). A 4xx (a required filter) is listed, not timed.
 */
const RUN = DB_URL !== undefined && process.env.VENDOR_P95 !== undefined;

const ALL = [
  'vendor_portal.view', 'vendor_portal.manage', 'vendor_portal.team_manage', 'vendor_portal.agreements', 'vendor_portal.licences',
  'vendor_portal.procurement', 'vendor_portal.liquidation', 'vendor_portal.reports', 'vendor_finance.view', 'vendor_finance.manage',
  'vendor_leads.view', 'vendor_leads.manage', 'vendor_ads.view', 'vendor_ads.manage',
];

/** Upstream answers in the shapes the dashboard and search expect, all empty. */
const upstreams = {
  call: (_service: string, _method: string, path: string) =>
    Promise.resolve(
      path.endsWith('/position') ? { position: [], openCount: 0, capped: false }
        : path.includes('/sor-lots') ? { storageRatePaise: 0, graceDays: 0, lots: [] }
          : path.includes('/search-docs') ? { docs: [], nextAfter: null }
            : path.includes('/ads/') && path.endsWith('/summary') ? { walletBalance: '0.00', liveBookings: 0, nextPremium: [] }
              : path.endsWith('/summary') ? { openLeads: 0, leads: [] }
                : [],
    ),
  page: () => Promise.resolve({ items: [], nextCursor: null }),
};

describe.skipIf(!RUN)('D-79 vendor portal read p95 (in-process)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildTestApp({ warehouseClient: new FakeWarehouse(), upstreams });
  });
  afterAll(() => app.close());

  it('every vendor read under 200 ms p95', async () => {
    const db = app.diContainer.resolve('db');
    const [top] = await db.vndPayable.groupBy({ by: ['vendorId'], _count: { _all: true }, orderBy: { _count: { vendorId: 'desc' } }, take: 1 });
    const vendorId = top?.vendorId ?? randomUUID();
    await db.vndProfile.upsert({ where: { id: vendorId }, create: { id: vendorId, tradeName: 'P95 Vendor', categoryIds: [], status: 'ACTIVE' }, update: {} });
    const user = vendorMember(vendorId, ...ALL);

    const spec = (await app.inject({ method: 'GET', url: '/api-docs.json' })).json<{ paths: Record<string, Record<string, unknown>> }>();
    const paths = Object.entries(spec.paths)
      .filter(([p, m]) => p.startsWith('/vendor/') && !p.includes('{') && 'get' in m)
      .map(([p]) => p);
    expect(paths.length).toBeGreaterThan(30);

    const time = async (url: string, calls: number, inFlight: number) => {
      const ms: number[] = [];
      const statuses = new Set<number>();
      let next = 0;
      await Promise.all(
        Array.from({ length: inFlight }, async () => {
          while (next < calls) {
            next += 1;
            const t0 = performance.now();
            const r = await call(app, 'GET', url, { user });
            ms.push(performance.now() - t0);
            statuses.add(r.statusCode);
          }
        }),
      );
      ms.sort((a, b) => a - b);
      const p = (x: number) => ms[Math.min(ms.length - 1, Math.floor((x / 100) * ms.length))] ?? 0;
      return { p50: p(50), p95: p(95), statuses: [...statuses] };
    };
    const f = (n: number) => `${n.toFixed(0).padStart(4)}ms`;
    const lines: string[] = [];
    const slow: string[] = [];
    const skipped: string[] = [];
    for (const url of paths) {
      const warm = await call(app, 'GET', url, { user });
      if (warm.statusCode >= 500) slow.push(`${url} ${String(warm.statusCode)}`);
      if (warm.statusCode >= 400) {
        skipped.push(`${url} ${String(warm.statusCode)}`);
        continue;
      }
      const one = await time(url, 20, 1);
      const ten = await time(url, 50, 10);
      const statuses = [...one.statuses, ...ten.statuses];
      lines.push(`${one.p95 > 50 ? '>50 ' : 'ok  '}${url.padEnd(48)} 1: p50=${f(one.p50)} p95=${f(one.p95)} | 10: p50=${f(ten.p50)} p95=${f(ten.p95)}  ${statuses.join(',')}`);
      if (one.p95 > 200 || statuses.some((x) => x >= 500)) slow.push(url);
    }
    process.stdout.write(`\nD-79 vendor read latency (in-process, vendor ${vendorId})\n${lines.join('\n')}\nnot timed (4xx): ${skipped.join(', ') || 'none'}\n`);
    expect(slow).toEqual([]);
  }, 600_000);
});
