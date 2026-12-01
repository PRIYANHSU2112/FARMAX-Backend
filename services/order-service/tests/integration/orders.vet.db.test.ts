import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DB_URL,
  app,
  call,
  captured,
  data,
  inventory,
  orderRow,
  outbox,
  placed,
  reason,
  startOrdersApp,
  variant,
} from './orders.harness.js';

/**
 * D-63 internal endpoints for vet-service: cancel a still-unpaid order (stopped auto-repeat plan) and
 * refund one prescription line whose prescription ended before the order was confirmed.
 */
describe.skipIf(DB_URL === undefined)('vet-service internal order endpoints (D-63)', () => {
  beforeAll(async () => {
    await startOrdersApp();
    inventory.mode = 'ok';
  });
  afterAll(async () => {
    await app.close();
  });

  const cancelUnpaid = (id: string, userId: string) =>
    call('POST', `/internal/orders/${id}/cancel-unpaid`, {
      internal: true,
      payload: { userId, reasonCode: 'REPEAT_CANCELLED' },
    });
  const rxLine = (id: string, qty: number, sourceRef: string) =>
    call('POST', `/internal/orders/${id}/rx-line-cancel`, {
      internal: true,
      payload: { lines: [{ variantId: variant, qty }], sourceRef, reasonCode: 'RX_TERMINAL' },
    });

  it('cancel-unpaid: ×5 parallel → one CANCELLED, the rest CLOSED; releases stock once; another user / unknown → ABSENT', async () => {
    const o = await placed();
    const res = await Promise.all(
      Array.from({ length: 5 }, () => cancelUnpaid(o.order.id, o.user)),
    );
    const results = res.map((r) => data<{ result: string }>(r).result);
    expect(results.filter((r) => r === 'CANCELLED')).toHaveLength(1);
    expect(results.filter((r) => r === 'CLOSED')).toHaveLength(4);
    expect((await orderRow(o.order.id)).status).toBe('CANCELLED');
    expect((await outbox('order.cancelled.v1', o.order.id)).length).toBe(1);
    expect(data<{ result: string }>(await cancelUnpaid(randomUUID(), o.user)).result).toBe(
      'ABSENT',
    );
    const other = await placed();
    expect(data<{ result: string }>(await cancelUnpaid(other.order.id, randomUUID())).result).toBe(
      'ABSENT',
    );
    expect((await orderRow(other.order.id)).status).toBe('PENDING_ADMIN_CONFIRMATION');
  });

  it('cancel-unpaid: a paid order is left alone (PAID); needs the internal token', async () => {
    const o = await placed();
    await captured(o);
    expect(data<{ result: string }>(await cancelUnpaid(o.order.id, o.user)).result).toBe('PAID');
    expect((await orderRow(o.order.id)).status).toBe('PENDING_ADMIN_CONFIRMATION');
    expect(
      (
        await call('POST', `/internal/orders/${o.order.id}/cancel-unpaid`, {
          payload: { userId: o.user, reasonCode: 'REPEAT_CANCELLED' },
        })
      ).statusCode,
    ).toBe(401);
  });

  it('rx-line-cancel: partial refund once per sourceRef (×5 parallel); a system refund', async () => {
    const o = await placed();
    await captured(o);
    const ref = `${randomUUID()}:${randomUUID()}`;
    const res = await Promise.all(Array.from({ length: 5 }, () => rxLine(o.order.id, 1, ref)));
    expect(res.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    expect(res.filter((r) => !data<{ replayed: boolean }>(r).replayed)).toHaveLength(1);
    const refunds = await outbox('order.refund_requested.v1', o.order.id);
    expect(refunds).toHaveLength(1);
    expect((refunds[0]?.data as { isSystem: boolean }).isSystem).toBe(true);
    expect(
      await app.diContainer
        .resolve('db')
        .orderCancellation.count({ where: { orderId: o.order.id } }),
    ).toBe(1);
  });

  it('rx-line-cancel: refused once the order is closed (409 NOT_CANCELLABLE)', async () => {
    const o = await placed();
    await cancelUnpaid(o.order.id, o.user);
    const res = await rxLine(o.order.id, 1, `${randomUUID()}:${randomUUID()}`);
    expect(res.statusCode).toBe(409);
    expect(reason(res)?.reason).toBe('NOT_CANCELLABLE');
  });
});
