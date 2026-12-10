import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, data, staff } from './harness.js';

/** D-76 P4: cold chain (#63) from handover readings; driver pay per node (#44). */
let app: FastifyInstance;
const NODE = randomUUID();
const db = () => app.diContainer.resolve('db');
const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/** A delivered stop at NODE with handover readings of the given statuses. */
const stop = async (statuses: string[]) => {
  const v = await db().lgxStopVisit.create({
    data: {
      tripId: randomUUID(),
      shipmentId: randomUUID(),
      attemptNo: 1,
      driverId: randomUUID(),
      warehouseId: NODE,
      status: 'DELIVERED',
      deliveredAt: new Date(Date.now() - 60_000),
    },
  });
  for (const [i, status] of statuses.entries())
    await db().lgxTempReading.create({
      data: {
        visitId: v.id,
        packageId: randomUUID(),
        loggerSerial: `LG-${randomUUID().slice(0, 8)}`,
        stage: 'HANDOVER',
        currentC: 5,
        status,
        readAt: new Date(Date.now() - 120_000 - i * 1000),
        source: 'MANUAL',
      },
    });
};

describe.skipIf(DB_URL === undefined)('D-76 logistics metrics against Postgres', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await stop(['COMPLIANT', 'COMPLIANT']);
    await stop(['COMPLIANT', 'EXCURSION']);
    await stop(['DATA_INCOMPLETE']);
    await stop([]); // no cold box: not a cold delivery
    for (const [gross, status] of [
      [100_000, 'APPROVED'],
      [50_050, 'AWAITING_APPROVAL'],
      [999_999, 'REJECTED'],
    ] as const)
      await db().lgxEarningStatement.create({
        data: {
          statementNo: `ES-${randomUUID().slice(0, 18)}`,
          driverId: randomUUID(),
          warehouseId: NODE,
          driverType: 'OWN',
          date: new Date(`${today}T00:00:00Z`),
          status,
          grossPaise: gross,
          deductionsPaise: status === 'APPROVED' ? -5_000 : 0,
        },
      });
  });

  afterAll(async () => {
    await app.close();
  });

  it('cold chain per node: in range, excursions per shipment, incomplete', async () => {
    const res = await call(
      app,
      'GET',
      `/admin/logistics/metrics/cold-chain?from=${today}&to=${today}`,
      staff(['cold_chain.view']),
    );
    expect(res.statusCode, res.body).toBe(200);
    const node = data<{ byNode: { warehouseId: string }[] }>(res).byNode.find(
      (n) => n.warehouseId === NODE,
    );
    expect(node).toEqual({
      warehouseId: NODE,
      coldDeliveries: 3,
      inRangePct: 33.3,
      excursionsPerShipment: 0.33,
    });
  });

  it('driver pay per node (rejected left out); permissions', async () => {
    const res = await call(
      app,
      'GET',
      `/admin/logistics/metrics/delivery-cost?from=${today}&to=${today}`,
      staff(['reports.view']),
    );
    expect(res.statusCode, res.body).toBe(200);
    const node = data<{ byNode: { warehouseId: string | null }[] }>(res).byNode.find(
      (n) => n.warehouseId === NODE,
    );
    expect(node).toEqual({ warehouseId: NODE, driverPay: 1450.5, statements: 2 });
    const q = `?from=${today}&to=${today}`;
    expect(
      (await call(app, 'GET', `/admin/logistics/metrics/cold-chain${q}`, staff(['reports.view'])))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await call(
          app,
          'GET',
          `/admin/logistics/metrics/delivery-cost${q}`,
          staff(['cold_chain.view']),
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await call(
          app,
          'GET',
          `/admin/logistics/metrics/cold-chain${q}`,
          staff([], { [NODE]: ['cold_chain.view'] }),
        )
      ).statusCode,
    ).toBe(403);
  });
});
