import { randomUUID } from 'node:crypto';

import { istToday } from '@farmx/common/stats';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DB_URL,
  app,
  call,
  captured,
  checkout,
  data,
  deliver,
  orderRow,
  placed,
  staff,
  startOrdersApp,
  variant,
} from './orders.harness.js';

const analyst = staff('reports.view', 'orders.view', 'orders.confirm');
const viewer = staff('orders.view');
const sections = staff('customers.view', 'prescriptions.view', 'support.view', 'catalogue.view');

interface Metric {
  key: string;
  value: number | null;
  numerator?: number;
  denominator?: number;
}

const today = istToday();
const marketplace = async (user = analyst) => {
  const res = await call('GET', `/admin/orders/metrics/marketplace?from=${today}&to=${today}`, {
    user,
  });
  if (res.statusCode !== 200) return res.statusCode;
  const m = data<{ metrics: Metric[] }>(res).metrics;
  const at = (key: string) => m.find((x) => x.key === key)!;
  return {
    gmv: at('gmv').value!,
    orders: at('orders').value!,
    k1n: at('k1').numerator!,
    k1d: at('k1').denominator!,
  };
};
const stats = async () =>
  data<{ ordersToday: number; gmvToday: string }>(
    await call('GET', '/admin/orders/stats', { user: analyst }),
  );
/** The D-76 columns (not part of the app's OrderRow). */
const facts = (id: string) =>
  app.diContainer.resolve('db').order.findUniqueOrThrow({
    where: { id },
    select: { cancelledGross: true, priceVerified: true },
  });
const listIds = async (query: string) =>
  data<{ id: string }[]>(
    await call('GET', `/admin/orders?limit=100&placedFrom=${today}T00:00:00%2B05:30&${query}`, {
      user: analyst,
    }),
  ).map((o) => o.id);

describe.skipIf(DB_URL === undefined)('D-76 marketplace metrics (DB)', () => {
  beforeAll(async () => {
    await startOrdersApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GMV = paid orders at published price ex-GST minus cancelled units; K1 checked at checkout', async () => {
    const before = await marketplace();
    const statsBefore = await stats();

    const unpaid = await placed();
    const paid = await placed();
    await captured(paid);
    const rejected = await placed();
    await captured(rejected);
    const reject = await call('POST', `/admin/orders/${rejected.order.id}/reject`, {
      user: analyst,
      payload: {
        expectedVersion: (await orderRow(rejected.order.id)).version,
        reasonCode: 'OUT_OF_STOCK_PHYSICAL',
        reason: 'Metrics test: closed without a sale',
      },
    });
    expect(reject.statusCode, reject.body).toBe(200);
    // Cancel 1 of the 2 units (₹100 each): GMV keeps ₹100.
    const cancel = await call('POST', `/orders/${paid.order.id}/cancel`, {
      user: paid.user,
      idem: `cx-${randomUUID()}`,
      payload: { lines: [{ variantId: variant, qty: 1 }], reasonCode: 'FLOCK_DELAYED' },
    });
    expect(cancel.statusCode, cancel.body).toBe(200);

    const row = await facts(paid.order.id);
    expect(Number(row.cancelledGross)).toBe(100);
    expect(row.priceVerified).toBe(true);
    expect((await facts(unpaid.order.id)).priceVerified).toBe(true);

    const after = await marketplace();
    if (typeof before === 'number' || typeof after === 'number') throw new Error('metrics failed');
    expect(after.gmv - before.gmv).toBeCloseTo(100, 2);
    expect(after.orders - before.orders).toBe(1);
    expect(after.k1n - before.k1n).toBe(1);
    expect(after.k1d - before.k1d).toBe(1);

    const statsAfter = await stats();
    expect(statsAfter.ordersToday - statsBefore.ordersToday).toBe(1);
    expect(Number(statsAfter.gmvToday) - Number(statsBefore.gmvToday)).toBeCloseTo(100, 2);

    const inGmv = await listIds('inGmv=true');
    expect(inGmv).toContain(paid.order.id);
    expect(inGmv).not.toContain(unpaid.order.id);
    expect(inGmv).not.toContain(rejected.order.id);
  });

  it('a line not charged its published price fails K1 and shows in the drill list', async () => {
    const before = await marketplace();
    const src = await placed();
    await captured(src);
    const db = app.diContainer.resolve('db');
    const { lines, ...order } = await db.order.findUniqueOrThrow({
      where: { id: src.order.id },
      include: { lines: true },
    });
    const trace = order.priceTrace as { lines: { unitPrice: number }[] };
    const id = randomUUID();
    // Same order written again with the trace one paisa above the charged price.
    await app.diContainer.resolve('runInTransaction')(async (tx) => {
      await app.diContainer.resolve('ordersRepository').create(
        tx,
        {
          ...order,
          id,
          orderNo: `ORD-T-${String(Date.now()).slice(-12)}`,
          idempotencyKey: id,
          priceVerified: null,
          priceTrace: {
            ...trace,
            lines: trace.lines.map((l) => ({ ...l, unitPrice: l.unitPrice + 1 })),
          },
          shipmentStates: undefined,
        } as never,
        lines.map((l) => ({ ...l, id: randomUUID(), orderId: undefined })) as never,
      );
    });
    expect((await facts(id)).priceVerified).toBe(false);
    const after = await marketplace();
    if (typeof before === 'number' || typeof after === 'number') throw new Error('metrics failed');
    expect(after.k1d - before.k1d).toBe(2);
    expect(after.k1n - before.k1n).toBe(1);
    const failed = await listIds('priceVerified=false');
    expect(failed).toContain(id);
    expect(failed).not.toContain(src.order.id);
  });

  it('needs reports.view', async () => {
    expect(await marketplace(viewer)).toBe(403);
  });

  // ── Phase 3 ──

  const metricsOf = async (path: string, user = sections) => {
    const res = await call('GET', `/admin/orders/metrics/${path}`, { user });
    expect(res.statusCode, res.body).toBe(200);
    const m = data<{ metrics: Metric[] }>(res).metrics;
    return (key: string) => m.find((x) => x.key === key)!;
  };
  const range = `from=${today}&to=${today}`;

  it('farm rollup: a repeat farm, its node and district; parallel rebuilds give the same rows', async () => {
    const first = await placed();
    await captured(first);
    await deliver('inventory.reservation_committed.v1', {
      reservationId: randomUUID(),
      orderRef: first.order.id,
      recovered: false,
      lines: [
        { warehouseId: '00000000-0000-7000-8000-000000000002', variantId: variant, qty: 1 },
        { warehouseId: '00000000-0000-7000-8000-000000000001', variantId: variant, qty: 1 },
      ],
    });
    // The same buyer and farm orders again.
    const add = await call('POST', '/cart/items', {
      user: first.user,
      payload: { variantId: variant, qty: 2 },
    });
    expect(add.statusCode, add.body).toBeLessThan(300);
    const cart = data<{ cartVersion: number }>(
      await call('GET', `/cart?farmId=${first.farmId}`, { user: first.user }),
    );
    const res = await checkout({ ...first, cartVersion: cart.cartVersion });
    expect(res.statusCode, res.body).toBe(201);
    await captured({ ...data<{ order: never; payment: never }>(res) });

    const svc = app.diContainer.resolve('ordersMetricsService');
    await Promise.all(Array.from({ length: 5 }, () => svc.rollup()));
    const db = app.diContainer.resolve('db');
    const months = await db.orderFarmMonth.findMany({ where: { farmId: first.farmId } });
    expect(months).toHaveLength(1);
    expect(months[0]?.orders).toBe(2);
    expect(Number(months[0]?.gmv)).toBe(400);
    const f = await db.orderFarmFirst.findUniqueOrThrow({ where: { farmId: first.farmId } });
    expect(f.secondAt).not.toBeNull();
    expect(f.crossCategory).toBe(false);
    // Tie on lines and qty → the lower warehouse id.
    expect(f.nodeId).toBe('00000000-0000-7000-8000-000000000001');

    const at = await metricsOf('farms');
    expect(at('repeatRate').value).toBeGreaterThan(0);
    expect(at('activeFarms').value).toBeGreaterThanOrEqual(1);
    const cohorts = data<{ cohorts: { cohort: string; size: number }[] }>(
      await call('GET', '/admin/orders/metrics/cohorts', { user: sections }),
    ).cohorts;
    expect(cohorts).toHaveLength(12);
    expect(cohorts.at(-1)?.size).toBeGreaterThanOrEqual(1);
    const rows = data<{ farmId: string; orders: number }[]>(
      await call('GET', `/admin/orders/metrics/farms/rows?month=${today.slice(0, 7)}&limit=100`, {
        user: sections,
      }),
    );
    expect(rows.find((r) => r.farmId === first.farmId)?.orders).toBe(2);
  });

  it('K4: pharma GMV from snapshot facts; only the Rx-linked part counts as prescribed', async () => {
    const before = await metricsOf('rx?' + range);
    const o = await placed();
    await captured(o);
    const db = app.diContainer.resolve('db');
    await db.orderLine.updateMany({ where: { orderId: o.order.id }, data: { rxRequired: true } });
    const mid = await metricsOf('rx?' + range);
    expect(mid('pharmaGmv').value! - before('pharmaGmv').value!).toBeCloseTo(200, 2);
    expect(mid('rxGmv').value! - before('rxGmv').value!).toBeCloseTo(0, 2);
    expect(await listIds('pharma=true')).toContain(o.order.id);
    expect(await listIds('channel=ASSISTED')).not.toContain(o.order.id);
    await db.orderLine.updateMany({
      where: { orderId: o.order.id },
      data: { rxId: randomUUID(), rxItemId: randomUUID() },
    });
    const after = await metricsOf('rx?' + range);
    expect(after('rxGmv').value! - before('rxGmv').value!).toBeCloseTo(200, 2);
  });

  it('#64: a blocked Rx item is logged once a day and routed by a consult about it', async () => {
    const before = await metricsOf('rx?' + range);
    const user = randomUUID();
    const item = randomUUID();
    const cart = app.diContainer.resolve('cartService');
    const repo = app.diContainer.resolve('cartRepository');
    await Promise.all([repo.logRxBlock(user, item), repo.logRxBlock(user, item)]);
    await deliver('vet.consultation_status_changed.v1', {
      consultationId: randomUUID(),
      consultNo: 'VC-1',
      farmId: randomUUID(),
      farmerUserId: user,
      vetId: null,
      bookingType: 'INSTANT',
      mode: 'CHAT',
      from: 'PAYMENT_PENDING',
      to: 'WAITING',
      slotStart: null,
      reason: null,
      variantId: item,
    });
    const after = await metricsOf('rx?' + range);
    expect(after('rxBlocked').value! - before('rxBlocked').value!).toBe(1);
    const stats = await cart.rxBlockStats(
      new Date(Date.now() - 60_000),
      new Date(Date.now() + 60_000),
    );
    expect(stats.routed).toBeGreaterThanOrEqual(1);
  });

  it('K9: an order with a ticket within 7 days is not self-service; the first ticket wins', async () => {
    const before = await metricsOf('self-service?' + range);
    const o = await placed();
    await captured(o);
    const ticket = (orderId: string | null) =>
      deliver('support.ticket_created.v1', {
        ticketId: randomUUID(),
        ticketNo: 'TK-1',
        app: 'CUSTOMER',
        requesterId: o.user,
        topicCode: 'ORDER',
        priority: 'LOW',
        team: 'SUPPORT',
        channel: 'APP',
        resolveDueAt: new Date().toISOString(),
        orderId,
      });
    await ticket(o.order.id);
    await ticket(o.order.id);
    await ticket(null);
    const after = await metricsOf('self-service?' + range);
    expect(after('k9').denominator! - before('k9').denominator!).toBe(1);
    expect(after('k9').numerator! - before('k9').numerator!).toBe(0);
    expect(after('ticketed').value! - before('ticketed').value!).toBe(1);
  });

  it('liquidity counts the sold active variant; section metrics need their own permission', async () => {
    const at = await metricsOf('liquidity');
    expect(at('liquidity').value).toBeGreaterThan(0);
    for (const path of ['farms', 'cohorts', 'liquidity', `rx?${range}`, `self-service?${range}`]) {
      const res = await call('GET', `/admin/orders/metrics/${path}`, { user: analyst });
      expect(res.statusCode, path).toBe(403);
    }
  });
});
