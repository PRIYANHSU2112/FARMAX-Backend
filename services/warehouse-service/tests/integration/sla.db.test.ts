import { randomUUID } from 'node:crypto';

import { istToday } from '@farmx/common/stats';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, data, staff } from './harness.js';

/** D-76 #74: approval SLA of the eight warehouse queues (admin audience). */
let app: FastifyInstance;
const admin = staff(['inventory.view', 'fulfilment.view']);
const T = istToday();
const at = (hhmm: string) => new Date(`${T}T${hhmm}:00+05:30`);

const ROUTES = [
  '/admin/wms/stock/adjustments/sla',
  '/admin/wms/stock/lifecycle/proposals/sla',
  '/admin/wms/receiving/variances/sla',
  '/admin/wms/receiving/debit-notes/sla',
  '/admin/wms/receiving/disposals/sla',
  '/admin/wms/putaway/approvals/sla',
  '/admin/wms/stock/restock-requests/sla',
  '/admin/wms/compliance/cases/sla',
];

describe.skipIf(DB_URL === undefined)('approval SLA, warehouse queues (Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });

  it.each(ROUTES)(
    '%s: 200 for the list permission, 403 without it, 422 without dates',
    async (url) => {
      const ok = await call(app, 'GET', `${url}?from=${T}&to=${T}`, admin);
      expect(ok.statusCode).toBe(200);
      expect(data<{ slaMinutes: number; entered: number }>(ok)).toMatchObject({
        slaMinutes: expect.any(Number) as unknown,
        entered: expect.any(Number) as unknown,
      });
      expect((await call(app, 'GET', `${url}?from=${T}&to=${T}`, staff([]))).statusCode).toBe(403);
      expect((await call(app, 'GET', url, admin)).statusCode).toBe(422);
    },
  );

  it('counts only the caller warehouses: one decided in time, one waiting', async () => {
    const wh = randomUUID();
    const base = {
      warehouseId: wh,
      lines: [],
      totalUnits: 1,
      reasonCode: 'DAMAGED',
      requestedBy: randomUUID(),
    };
    const db = app.diContainer.resolve('db');
    await db.wmsStockAdjustment.createMany({
      data: [
        {
          ...base,
          adjNo: `SLA-${randomUUID().slice(0, 8)}`,
          idempotencyKey: randomUUID(),
          status: 'APPLIED',
          decidedBy: randomUUID(),
          createdAt: at('10:00'),
          decidedAt: at('11:00'),
        },
        {
          ...base,
          adjNo: `SLA-${randomUUID().slice(0, 8)}`,
          idempotencyKey: randomUUID(),
          status: 'PENDING_APPROVAL',
          createdAt: at('10:00'),
        },
      ],
    });
    const caller = { access: { scope: () => [wh] } } as never;
    const sla = await app.diContainer
      .resolve('stockService')
      .adjustmentSla(caller, { from: T, to: T });
    expect(sla).toMatchObject({ slaMinutes: 540, entered: 2, inSla: 1, open: 1 });
  });
});
