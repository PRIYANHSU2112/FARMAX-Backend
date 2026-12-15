import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, readP95, staff } from './harness.js';

/**
 * D-78: in-process latency of the new / changed read APIs on the test DB. Opt-in: WAREHOUSE_P95=1.
 * Same rules as d77.p95 (`readP95`): p95 > 200 ms one at a time or a non-200 fails.
 */
const RUN = DB_URL !== undefined && process.env.WAREHOUSE_P95 !== undefined;
const KEYS = ['warehouse.view', 'inventory.view', 'fulfilment.view', 'fulfilment.supervise', 'returns.view'];

describe.skipIf(!RUN)('D-78 read p95 (in-process)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(() => app.close());

  it('every D-78 read path under 200 ms p95', async () => {
    const db = app.diContainer.resolve('db');
    // The newest supplier invoice (left by the D-78 DB tests) picks the warehouse.
    const inv = await db.wmsSupplierInvoice.findFirst({ orderBy: { createdAt: 'desc' } });
    const W = inv?.warehouseId ?? '';
    const q = `warehouseId=${W}`;
    const paths: [string, string][] = [
      ['portal me (C53)', '/wms/me'],
      ['team summary (N01)', `/wms/team/summary?${q}`],
      ['team tasks (N02)', `/wms/team/tasks?${q}`],
      ['approval inbox (N03)', `/wms/approvals/inbox?${q}`],
      ['integrations (N24)', `/wms/integrations/status?${q}`],
      ['audit (N25)', `/wms/audit?${q}`],
      ['numbering (N29)', '/wms/settings/numbering'],
      ['invoice ledger (N44)', `/wms/stock/accounting/documents?${q}`],
      ['invoice detail (N45)', `/wms/stock/accounting/documents/${inv?.id ?? ''}`],
      ['warehouse detail (C52)', `/admin/warehouses/${W}`],
      ['returns kpis', `/wms/returns/kpis?${q}`],
      ['returns analytics', `/wms/returns/analytics?${q}`],
    ];
    const slow = await readP95(app, `D-78 read latency (in-process, warehouse ${W})`, paths, () => staff(KEYS));
    expect(slow).toEqual([]);
  }, 600_000);
});
