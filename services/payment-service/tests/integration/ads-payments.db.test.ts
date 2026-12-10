import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  type Checkout,
  DB_URL,
  type Payment,
  buildTestApp,
  call,
  data,
  deliver,
  errorOf,
  outboxEvents,
  paymentRow,
  refundsOf,
  staff,
} from './harness.js';

let app: FastifyInstance;

/** ads-service: create (or reuse) the payment of one ad_payments row (D-73). */
const adsPayment = (o: {
  referenceId?: string;
  referenceType?: 'AD_BOOKING' | 'AD_TOPUP';
  userId: string;
  amountPaise?: number;
  expiresInMs?: number;
}) =>
  call(app, 'POST', '/internal/payments/ads', {
    internal: true,
    payload: {
      referenceType: o.referenceType ?? 'AD_BOOKING',
      referenceId: o.referenceId ?? randomUUID(),
      userId: o.userId,
      amountPaise: o.amountPaise ?? 1_837_000,
      currency: 'INR',
      expiresAt: new Date(Date.now() + (o.expiresInMs ?? 15 * 60_000)).toISOString(),
    },
  });

/** A vendor pays through ads-service: mock checkout + verify on the internal routes. */
const vendorPays = async (vendor: string, paymentId: string) => {
  const cb = await call(app, 'POST', `/internal/payments/${paymentId}/mock/succeed`, {
    internal: true,
    payload: { userId: vendor },
  });
  if (cb.statusCode !== 200) throw new Error(cb.body);
  const res = await call(app, 'POST', `/internal/payments/${paymentId}/verify`, {
    internal: true,
    payload: { ...data(cb), userId: vendor },
  });
  if (res.statusCode !== 200) throw new Error(res.body);
  return data<Payment>(res);
};

const askRefund = (p: { paymentId: string; referenceId: string; sourceRef?: string }) => ({
  sourceRef: p.sourceRef ?? `ads:${randomUUID()}`,
  paymentId: p.paymentId,
  referenceType: 'AD_BOOKING',
  referenceId: p.referenceId,
  amountPaise: 1_837_000,
  reason: 'REJECTED AD-26-0318',
  requestedBy: null,
});

describe.skipIf(DB_URL === undefined)('ads-service payments (D-73)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('one payment per ad payment (idempotent), purpose ADS + AD_BOOKING, no order', async () => {
    const vendor = randomUUID();
    const referenceId = randomUUID();
    const a = data<Checkout>(await adsPayment({ referenceId, userId: vendor }));
    const b = data<Checkout>(await adsPayment({ referenceId, userId: vendor }));
    expect(b.paymentId).toBe(a.paymentId);
    expect(await paymentRow(app, a.paymentId)).toMatchObject({
      purpose: 'ADS',
      referenceType: 'AD_BOOKING',
      referenceId,
      orderId: null,
    });
    const other = await adsPayment({ referenceId, userId: vendor, amountPaise: 100 });
    expect(errorOf(other).details?.reason).toBe('REFERENCE_MISMATCH');
  });

  it('a vendor verifies on the internal route (own payment only) → payment.ads_captured.v1 only', async () => {
    const vendor = randomUUID();
    const p = data<Checkout>(
      await adsPayment({ userId: vendor, referenceType: 'AD_TOPUP', amountPaise: 10_000_000 }),
    );
    const stranger = await call(app, 'POST', `/internal/payments/${p.paymentId}/mock/succeed`, {
      internal: true,
      payload: { userId: randomUUID() },
    });
    expect(stranger.statusCode).toBe(404);
    expect((await vendorPays(vendor, p.paymentId)).status).toBe('CAPTURED');
    const captured = await outboxEvents(app, 'payment.ads_captured.v1', p.paymentId);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.data).toMatchObject({ referenceType: 'AD_TOPUP', amountPaise: 10_000_000 });
    expect(await outboxEvents(app, 'payment.captured.v1', p.paymentId)).toHaveLength(0);
    expect(await outboxEvents(app, 'payment.vet_service_captured.v1', p.paymentId)).toHaveLength(0);
  });

  it('expiry → payment.ads_failed.v1 (final)', async () => {
    const late = data<Checkout>(await adsPayment({ userId: randomUUID(), expiresInMs: 1_000 }));
    await new Promise((r) => setTimeout(r, 1_100));
    await app.diContainer.resolve('paymentsService').expireDue();
    const failed = await outboxEvents(app, 'payment.ads_failed.v1', late.paymentId);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data).toMatchObject({ final: true, errorCode: 'EXPIRED' });
  });

  it('ads.refund_requested.v1 refunds once (sourceRef) → payment.ads_refunded.v1 PROCESSED', async () => {
    const vendor = randomUUID();
    const referenceId = randomUUID();
    const p = data<Checkout>(await adsPayment({ referenceId, userId: vendor }));
    await vendorPays(vendor, p.paymentId);
    const ask = askRefund({ paymentId: p.paymentId, referenceId });
    await deliver(app, 'ads.refund_requested.v1', ask);
    await deliver(app, 'ads.refund_requested.v1', ask);
    const rows = await refundsOf(app, p.paymentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orderId: null, referenceType: 'AD_BOOKING', referenceId });
    await app.diContainer.resolve('refundsService').executeDue();
    const done = await outboxEvents(app, 'payment.ads_refunded.v1', p.paymentId);
    expect(done.at(-1)?.data).toMatchObject({ status: 'PROCESSED', referenceId });
    expect(await outboxEvents(app, 'payment.vet_service_refunded.v1', p.paymentId)).toHaveLength(0);
  });

  it('a refused refund is CLOSED for the wallet fallback: never retried, never refunded twice', async () => {
    const referenceId = randomUUID();
    // Not captured → refused for good at once (the same path as a gateway refusal).
    const p = data<Checkout>(await adsPayment({ referenceId, userId: randomUUID() }));
    const ask = askRefund({ paymentId: p.paymentId, referenceId });
    await deliver(app, 'ads.refund_requested.v1', ask);
    const [r] = await refundsOf(app, p.paymentId);
    if (r === undefined) throw new Error('no refund');
    expect(r).toMatchObject({ status: 'FAILED_FINAL', lastError: 'PAYMENT_NOT_CAPTURED' });
    const failed = await outboxEvents(app, 'payment.ads_refunded.v1', referenceId);
    expect(failed.at(-1)?.data).toMatchObject({ status: 'FAILED', refundId: r.id });

    const close = () =>
      call(app, 'POST', `/internal/refunds/${r.id}/close`, {
        internal: true,
        payload: { reason: 'Paid into the ad wallet (SOURCE_REFUND_FAILED)' },
      });
    const [first, second] = await Promise.all([close(), close()]);
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(data<{ status: string }>(first).status).toBe('CLOSED');

    const admin = staff('refunds.initiate');
    const retry = await call(app, 'POST', `/admin/refunds/${r.id}/retry`, {
      user: admin,
      payload: { reason: 'Try the bank again' },
      headers: { 'idempotency-key': randomUUID() },
    });
    expect([retry.statusCode, errorOf(retry).details?.reason]).toEqual([409, 'NOT_FAILED']);

    // The same request again answers FAILED and changes nothing.
    await deliver(app, 'ads.refund_requested.v1', ask);
    const after = await refundsOf(app, p.paymentId);
    expect(after).toHaveLength(1);
    expect(after[0]?.status).toBe('CLOSED');
    expect(await outboxEvents(app, 'payment.ads_refunded.v1', referenceId)).toHaveLength(2);
  });

  it('only a FAILED_FINAL refund can be closed', async () => {
    const vendor = randomUUID();
    const referenceId = randomUUID();
    const p = data<Checkout>(await adsPayment({ referenceId, userId: vendor }));
    await vendorPays(vendor, p.paymentId);
    await deliver(
      app,
      'ads.refund_requested.v1',
      askRefund({ paymentId: p.paymentId, referenceId }),
    );
    const [r] = await refundsOf(app, p.paymentId);
    const res = await call(app, 'POST', `/internal/refunds/${r?.id ?? ''}/close`, {
      internal: true,
      payload: { reason: 'Closed before the bank answered' },
    });
    expect([res.statusCode, errorOf(res).details?.reason], res.body).toEqual([409, 'NOT_FAILED']);
  });
});
