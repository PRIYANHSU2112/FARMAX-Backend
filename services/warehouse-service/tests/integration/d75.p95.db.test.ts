import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, staff } from './harness.js';

/**
 * D-75 P6: in-process latency of the D-75 read APIs on the test DB (opt-in: WAREHOUSE_P95=1).
 * Handler + Prisma + Postgres only, no gateway / network (the live run is `scripts/load.ts`).
 * Per path: 20 calls one at a time (API latency; fails when p95 > 200 ms or a call is not 200),
 * then 50 calls 10 in flight (one process under load: printed, `>200` marked). `>50` marks reads
 * that miss the 50 ms aim. A fresh user per path (rate limits).
 */
const RUN = DB_URL !== undefined && process.env.WAREHOUSE_P95 !== undefined;
const KEYS = [
  'warehouse.view',
  'inventory.view',
  'fulfilment.view',
  'fulfilment.manage',
  'fulfilment.supervise',
  'logistics.consignment_view',
  'logistics.dispatch_assign',
  'logistics.fleet_manage',
];

describe.skipIf(!RUN)('D-75 read p95 (in-process)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(() => app.close());

  it('every D-75 read path under 200 ms p95', async () => {
    const db = app.diContainer.resolve('db');
    // The newest D-75 trip (left by the dispatch DB tests) picks the warehouse.
    const trip = await db.wmsTrip.findFirst({
      where: { flowVersion: 1 },
      orderBy: { createdAt: 'desc' },
    });
    const W = trip?.warehouseId ?? '';
    const ship = await db.wmsShipment.findFirst({
      where: { warehouseId: W },
      orderBy: { createdAt: 'desc' },
    });
    const vehicle = await db.wmsVehicle.findFirst({ where: { warehouseId: W } });
    const t = trip?.id ?? '';
    const s = ship?.id ?? '';
    const q = `warehouseId=${W}`;
    const paths: [string, string][] = [
      ['control summary (05.01)', `/wms/fulfilment/control/summary?${q}`],
      ['ops orders (05.20)', `/wms/fulfilment/ops/orders?tab=all&${q}`],
      ['pick plan (05.07)', `/wms/fulfilment/shipments/${s}/pick-plan`],
      ['documents (05.04)', `/wms/fulfilment/shipments/${s}/documents`],
      ['pick & pack summary (06.01)', `/wms/fulfilment/pnp/summary?${q}`],
      ['processing by zone', `/wms/fulfilment/processing/by-zone?${q}`],
      ['processing picked', `/wms/fulfilment/processing?stage=picked&${q}`],
      ['waves', `/wms/fulfilment/waves?${q}`],
      ['waves eligible', `/wms/fulfilment/waves/eligible?${q}`],
      ['short picks', `/wms/fulfilment/short-picks?${q}`],
      ['recent scans', `/wms/fulfilment/scans/recent?${q}`],
      ['packing (06.07)', `/wms/fulfilment/shipments/${s}/packing`],
      ['material stock', `/wms/fulfilment/pack-materials/stock?${q}`],
      ['dispatch board (W11.01)', `/wms/dispatch/board?tab=ready&${q}`],
      ['dispatch kpis (07)', `/wms/dispatch/board/kpis?${q}`],
      ['dispatch activity', `/wms/dispatch/activity?${q}`],
      ['readiness (W11.02)', `/wms/dispatch/shipments/${s}/readiness`],
      ['trip detail (W11.07)', `/wms/dispatch/trips/${t}`],
      ['checklist (W11.05)', `/wms/dispatch/trips/${t}/checklist`],
      ['scan-out (W11.06)', `/wms/dispatch/trips/${t}/scan-out`],
      ['courier consignments', `/wms/dispatch/courier-consignments?${q}`],
      ['fleet summary (W18.01)', `/wms/dispatch/fleet/summary?${q}`],
      ['fleet board (W18.01)', `/wms/dispatch/fleet/board?${q}`],
      ['load plan (W18.04)', `/wms/dispatch/trips/${t}/load-plan`],
      ['route + outcomes (W18.08)', `/wms/dispatch/trips/${t}/route`],
      ['closure (W18.09)', `/wms/dispatch/trips/${t}/closure`],
      ['trip costs (W18.10)', `/wms/dispatch/trips/${t}/costs`],
      ['running cost (W18.10)', `/wms/dispatch/fleet/running-cost?${q}`],
      ['maintenance (W18.11)', `/wms/dispatch/maintenance?${q}`],
      ['vehicle maintenance', `/wms/dispatch/vehicles/${vehicle?.id ?? ''}/maintenance`],
      ['vehicles (W18.02)', `/wms/dispatch/vehicles?${q}`],
      ['drivers (W18.03)', `/wms/dispatch/drivers?${q}`],
    ];
    const run = async (url: string, user: string, calls: number, inFlight: number) => {
      const ms: number[] = [];
      const statuses = new Set<number>();
      let next = 0;
      await Promise.all(
        Array.from({ length: inFlight }, async () => {
          while (next < calls) {
            next += 1;
            const t0 = performance.now();
            const r = await call(app, 'GET', url, user);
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
      const user = staff(KEYS);
      await call(app, 'GET', url, user); // warm-up (plans, caches)
      const one = await run(url, user, 20, 1); // API latency, nothing else running
      const ten = await run(url, user, 50, 10); // one process under 10 concurrent requests
      lines.push(
        `${one.p95 > 50 ? '>50 ' : 'ok  '}${name.padEnd(30)} 1: p50=${f(one.p50)} p95=${f(one.p95)} | 10: p50=${f(ten.p50)} p95=${f(ten.p95)}${ten.p95 > 200 ? ' >200' : ''}  ${[...one.statuses, ...ten.statuses].join(',')}`,
      );
      if (one.p95 > 200 || [...one.statuses, ...ten.statuses].some((x) => x !== 200))
        slow.push(name);
    }
    process.stdout.write(`\nD-75 read latency (in-process, warehouse ${W})\n${lines.join('\n')}\n`);
    expect(slow).toEqual([]);
  }, 600_000);
});
