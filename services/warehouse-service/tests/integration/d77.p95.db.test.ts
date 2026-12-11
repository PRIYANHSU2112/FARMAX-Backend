import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, readP95, staff } from './harness.js';

/**
 * D-77 P9: in-process latency of the D-77 read APIs (transfers, exceptions, quarantine, cold chain,
 * returns, compliance, ownership, valuation) on the test DB. Opt-in: WAREHOUSE_P95=1. Same rules
 * as d75.p95 (`readP95`): p95 > 200 ms one at a time or a non-200 fails.
 */
const RUN = DB_URL !== undefined && process.env.WAREHOUSE_P95 !== undefined;
const KEYS = [
  'warehouse.view',
  'inventory.view',
  'inventory.configure',
  'fulfilment.view',
  'quality.view',
  'cold_chain.view',
  'returns.view',
  'vendors.view',
  'compliance.view',
  'compliance.review',
  'settlements.view',
];

describe.skipIf(!RUN)('D-77 read p95 (in-process)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(() => app.close());

  it('every D-77 read path under 200 ms p95', async () => {
    const db = app.diContainer.resolve('db');
    // The newest transfer (left by the D-77 DB tests) picks the warehouse.
    const tr = await db.wmsTransfer.findFirst({ orderBy: { createdAt: 'desc' } });
    const W = tr?.sourceWarehouseId ?? '';
    const q = `warehouseId=${W}`;
    const day = new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);
    const from = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const to = new Date().toISOString();
    const span = `from=${from}&to=${to}`;
    const paths: [string, string][] = [
      ['transfers (W12.01)', `/wms/stock/transfers?${q}`],
      ['transfer kpis', `/wms/stock/transfers/kpis?${q}`],
      ['transfer claims (W12.10)', '/wms/stock/transfer-claims'],
      ['transfer lanes (W12.09)', '/wms/stock/transfer-lanes'],
      ['replenishment (W21.08)', `/wms/stock/replenishment/suggestions?${q}`],
      ['exceptions (W15.01)', `/wms/fulfilment/exceptions?${q}`],
      ['exception kpis', `/wms/fulfilment/exceptions/kpis?${q}`],
      ['exception analysis (W15.08)', `/wms/fulfilment/exceptions/analysis?from=${day}&to=${day}`],
      ['exception rules (W15.07)', '/wms/fulfilment/exception-rules'],
      ['quarantine kpis (W14.01)', `/wms/quarantine/kpis?${q}`],
      ['holds', `/wms/quarantine/holds?${q}`],
      ['expiry 0-30 (W14.04)', `/wms/quarantine/expiry?bucket=0-30&${q}`],
      ['investigations (W14.07)', '/wms/quarantine/investigations'],
      ['write-offs (W14.09)', '/wms/quarantine/write-offs'],
      ['vendor returns (W14.10)', '/wms/quarantine/vendor-returns'],
      ['cold dashboard (W10.01)', `/wms/coldchain/dashboard?${q}`],
      ['cold readings (W10.02)', `/wms/coldchain/readings?${q}&${span}`],
      ['cold report (W10.06)', `/wms/coldchain/reports?${q}&${span}`],
      ['excursions (W10.05)', `/wms/coldchain/excursions?${q}`],
      ['devices (W10.08)', `/wms/coldchain/devices?${q}`],
      ['calendar (W10.10)', `/wms/coldchain/calendar?${q}&from=${day}&to=${day}`],
      ['asset kpis (W10.11)', `/wms/coldchain/assets/kpis?${q}`],
      ['returns (W17)', `/wms/returns?${q}`],
      ['compliance queue (W20.01)', `/wms/compliance/queue?${q}`],
      ['compliance kpis', `/wms/compliance/kpis?${q}`],
      ['e-way bills (W20.03)', `/wms/compliance/eway-bills?${q}`],
      ['licence rules (W20.06)', '/wms/compliance/rules'],
      ['buyer licences (W20.07)', '/wms/compliance/buyer-licences'],
      ['ownership kpis (W19.01)', `/wms/stock/ownership/kpis?${q}`],
      ['ownership vendors', `/wms/stock/ownership/vendors?${q}`],
      ['SOR ageing (W19.06)', `/wms/stock/ownership/ageing?${q}`],
      ['ownership rules (W19.02)', '/wms/vendors/ownership-rules'],
      ['title events (W19.03)', '/wms/vendors/title-events'],
      ['SOR returns due', '/wms/vendors/sor-returns-due'],
      ['valuation periods (W21.09)', '/wms/valuation/periods'],
      ['valuation snapshots', `/wms/valuation/snapshots?period=${day.slice(0, 7)}`],
    ];
    const slow = await readP95(app, `D-77 read latency (in-process, warehouse ${W})`, paths, () => staff(KEYS));
    expect(slow).toEqual([]);
  }, 600_000);
});
