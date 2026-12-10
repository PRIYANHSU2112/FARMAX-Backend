import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, data, staff } from './harness.js';

/** D-76 P4: completed-order facts (K6, OTIF, fill, perfect, split), POD, cost and node reads. */
let app: FastifyInstance;
const NODE = randomUUID();
const finance = staff(['reports.view']);
const other = staff(['inventory.view']);
const db = () => app.diContainer.resolve('db');
const istDay = (offset: number) =>
  new Date(Date.now() + 330 * 60_000 + offset * 86_400_000).toISOString().slice(0, 10);
const at = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);
const Y = istDay(-1);
const T = istDay(0);
const V = randomUUID();

interface Node {
  warehouseId: string;
  orders: number;
  onTimePct: number | null;
  otifPct: number | null;
  fillPct: number | null;
  perfectPct: number | null;
  splitPct: number | null;
  podPct: number | null;
}

/** One paid order at NODE with one line of 10 units; shipments as given. */
const order = async (o: {
  promisedBy: Date;
  shipments: {
    deliveredAt: Date | null;
    delivered: number;
    status?: string;
    pod?: boolean;
    rescheduledFor?: Date;
  }[];
  backorder?: 'OPEN' | 'ALLOCATED';
}) => {
  const orderId = randomUUID();
  await db().wmsFulfilmentOrder.create({
    data: {
      orderId,
      orderNo: `FX-${orderId.slice(0, 8)}`,
      orderStatus: 'IN_FULFILMENT',
      paymentStatus: 'PAID',
      placedAt: at(Y, '06:00'),
      paidAt: at(Y, '06:00'),
      promisedBy: o.promisedBy,
      lines: { create: [{ lineNo: 1, variantId: V, qty: 10 }] },
    },
  });
  for (const [i, s] of o.shipments.entries()) {
    const sh = await db().wmsShipment.create({
      data: {
        shipmentNo: `SHP-${randomUUID().slice(0, 12)}`,
        orderId,
        warehouseId: NODE,
        status: (s.status ?? 'DELIVERED') as never,
        dispatchedAt: at(Y, '08:00'),
        deliveredAt: s.deliveredAt,
        lineCount: 1,
        unitCount: s.delivered,
        rescheduledFor: s.rescheduledFor ?? null,
        lines: {
          create: [
            {
              lineNo: i + 1,
              orderLineNo: 1,
              variantId: V,
              qty: s.delivered,
              deliveredQty: s.delivered,
            },
          ],
        },
      },
    });
    if (s.pod === true)
      await db().wmsPod.create({
        data: {
          shipmentId: sh.id,
          receiverName: 'Farm owner',
          receivedLines: [],
          mediaKeys: ['pod/1.jpg'],
          byOtp: true,
        },
      });
  }
  if (o.backorder !== undefined)
    await db().wmsBackorder.create({
      data: { orderId, variantId: V, qty: 1, status: o.backorder },
    });
  return orderId;
};

const fulfilment = async (from: string, to: string) => {
  const res = await call(
    app,
    'GET',
    `/admin/wms/metrics/fulfilment?from=${from}&to=${to}`,
    finance,
  );
  expect(res.statusCode, res.body).toBe(200);
  return data<{ byNode: Node[]; metrics: { key: string; value: number | null }[] }>(res);
};

describe.skipIf(DB_URL === undefined)('D-76 warehouse metrics against Postgres', () => {
  let late = '';
  beforeAll(async () => {
    app = await buildTestApp();
    // A: one shipment on time, in full, POD with OTP + photo → on time, OTIF, perfect.
    await order({
      promisedBy: at(Y, '18:00'),
      shipments: [{ deliveredAt: at(Y, '12:00'), delivered: 10, pod: true }],
    });
    // B: split, the second leg late → late, not OTIF, split.
    await order({
      promisedBy: at(Y, '18:00'),
      shipments: [
        { deliveredAt: at(Y, '12:00'), delivered: 5 },
        { deliveredAt: at(Y, '20:00'), delivered: 5 },
      ],
    });
    // C: delivered but an OPEN backorder → not complete, left out.
    await order({
      promisedBy: at(Y, '18:00'),
      shipments: [{ deliveredAt: at(Y, '12:00'), delivered: 9 }],
      backorder: 'OPEN',
    });
    // D: re-delivered inside a rescheduled slot but after the original promise → late.
    late = await order({
      promisedBy: at(Y, '10:00'),
      shipments: [{ deliveredAt: at(Y, '15:00'), delivered: 10, rescheduledFor: at(Y, '14:00') }],
    });
    // E: on time but short (9 of 10) and an ALLOCATED backorder → not in full, not first fill.
    await order({
      promisedBy: at(Y, '18:00'),
      shipments: [{ deliveredAt: at(Y, '12:00'), delivered: 9 }],
      backorder: 'ALLOCATED',
    });
    // F: delivered today → only in the live part.
    await order({
      promisedBy: at(T, '23:59'),
      shipments: [{ deliveredAt: new Date(Date.now() - 60_000), delivered: 10 }],
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('rollup ×5 in parallel → the same rows; completed orders only, on their last-delivery day', async () => {
    const metrics = app.diContainer.resolve('fulfilmentMetrics');
    await Promise.all(Array.from({ length: 5 }, () => metrics.rollup()));
    const rows = await db().wmsOrderDaily.findMany({ where: { nodeId: NODE } });
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.day.toISOString().slice(0, 10) === Y)).toBe(true);
    expect(rows.find((r) => r.orderId === late)?.onTime).toBe(false);
  });

  it('K6, OTIF, fill, perfect, split and POD per node; today read live', async () => {
    const past = (await fulfilment(Y, Y)).byNode.find((n) => n.warehouseId === NODE);
    expect(past).toMatchObject({
      orders: 4,
      onTimePct: 50,
      otifPct: 25,
      fillPct: 75,
      perfectPct: 25,
      splitPct: 25,
      // 6 delivered consignments, one with an OTP POD and a photo.
      podPct: 16.7,
    });
    const live = (await fulfilment(Y, T)).byNode.find((n) => n.warehouseId === NODE);
    expect(live?.orders).toBe(5);
  });

  it('delivery cost: running costs per node; node health answers; reports.view only', async () => {
    await db().wmsTripCost.createMany({
      data: [
        {
          tripId: randomUUID(),
          warehouseId: NODE,
          type: 'FUEL',
          amountPaise: 150_000n,
          createdBy: randomUUID(),
          createdAt: new Date(),
        },
        {
          tripId: randomUUID(),
          warehouseId: NODE,
          type: 'TOLL',
          amountPaise: 25_050n,
          createdBy: randomUUID(),
          createdAt: new Date(),
        },
      ],
    });
    const res = await call(
      app,
      'GET',
      `/admin/wms/metrics/delivery-cost?from=${T}&to=${T}`,
      finance,
    );
    expect(res.statusCode, res.body).toBe(200);
    const node = data<{ byNode: { warehouseId: string; tripCost: number }[] }>(res).byNode.find(
      (n) => n.warehouseId === NODE,
    );
    expect(node?.tripCost).toBe(1750.5);
    const nodes = await call(app, 'GET', `/admin/wms/metrics/nodes?from=${Y}&to=${T}`, finance);
    expect(nodes.statusCode, nodes.body).toBe(200);
    expect(Array.isArray(data<{ nodes: unknown[] }>(nodes).nodes)).toBe(true);
    for (const path of ['fulfilment', 'delivery-cost', 'nodes'])
      expect(
        (await call(app, 'GET', `/admin/wms/metrics/${path}?from=${T}&to=${T}`, other)).statusCode,
      ).toBe(403);
    expect(
      (await call(app, 'GET', `/wms/metrics/fulfilment?from=${T}&to=${T}`, finance)).statusCode,
    ).toBe(404);
  });
});
