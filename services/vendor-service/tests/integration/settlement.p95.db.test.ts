import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, FakeWarehouse, buildTestApp, call, staff } from './harness.js';

/**
 * D-77 P9: in-process latency of the settlement reads on the test DB (opt-in: VENDOR_P95=1).
 * Per path: warm-up, 20 calls one at a time (fails when p95 > 200 ms or a call is not 200), then
 * 50 calls 10 in flight (printed). `>50` marks reads that miss the 50 ms aim. The KPI read is
 * timed uncached (Redis is the in-memory fake, so its 30 s cache is real only after the first call).
 */
const RUN = DB_URL !== undefined && process.env.VENDOR_P95 !== undefined;

describe.skipIf(!RUN)('D-77 settlement read p95 (in-process)', () => {
  let app: FastifyInstance;
  const wh = new FakeWarehouse();
  beforeAll(async () => {
    app = await buildTestApp({ warehouseClient: wh });
  });
  afterAll(() => app.close());

  it('every settlement read under 200 ms p95', async () => {
    const user = staff('settlements.view', 'settlements.reverse', 'settlements.export');
    const day = new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);
    const span = `from=${day.slice(0, 8)}01&to=${day}`;
    const db = app.diContainer.resolve('db');
    const run = await db.vndRun.findFirst({ orderBy: { createdAt: 'desc' }, select: { id: true } });
    const bill = await db.vndBill.findFirst({
      orderBy: { id: 'desc' },
      select: { id: true, vendorId: true },
    });
    const id = bill?.vendorId ?? '';
    wh.vendors.set(id, { id, code: 'V-P95', name: 'P95', gstin: null, status: 'ACTIVE' });
    const paths: [string, string][] = [
      ['kpis (W19.05)', '/admin/settlements/kpis'],
      ['positions (D-84)', '/admin/settlements/positions'],
      ['daily bills (D-84)', '/admin/settlements/bills'],
      ['daily bill detail', `/admin/settlements/bills/${bill?.id ?? ''}`],
      ['vendor invoices', '/admin/settlements/invoices'],
      ['returned payments', '/admin/settlements/payment-returns'],
      ['bank changes', '/admin/settlements/payee-changes'],
      ['metrics #21 #47 #48', `/admin/settlements/metrics?${span}`],
      ['metrics #51 reversals', `/admin/settlements/metrics/reversals?${span}`],
      ['payables (W19.04)', '/admin/settlements/payables'],
      ['payables on hold', '/admin/settlements/payables?status=ON_HOLD'],
      ['runs (W19.05)', '/admin/settlements/runs'],
      ['run detail', `/admin/settlements/runs/${run?.id ?? ''}`],
      ['deductions (W19.07)', '/admin/settlements/deductions'],
      ['terms', '/admin/settlements/terms'],
      ['reversals', '/admin/settlements/reversals'],
      ['statements (W19.08)', '/admin/settlements/statements'],
    ];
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
    for (const [name, url] of paths) {
      await call(app, 'GET', url, { user });
      const one = await time(url, 20, 1);
      const ten = await time(url, 50, 10);
      const statuses = [...one.statuses, ...ten.statuses];
      lines.push(
        `${one.p95 > 50 ? '>50 ' : 'ok  '}${name.padEnd(24)} 1: p50=${f(one.p50)} p95=${f(one.p95)} | 10: p50=${f(ten.p50)} p95=${f(ten.p95)}  ${statuses.join(',')}`,
      );
      if (one.p95 > 200 || statuses.some((x) => x !== 200)) slow.push(name);
    }
    process.stdout.write(`\nD-77 settlement read latency (in-process)\n${lines.join('\n')}\n`);
    expect(slow).toEqual([]);
  }, 300_000);
});
