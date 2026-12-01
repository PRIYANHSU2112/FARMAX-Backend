import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  type Checkout,
  DB_URL,
  buildTestApp,
  call,
  customer,
  data,
  deliver,
  errorOf,
  outboxEvents,
  payAndVerify,
  paymentRow,
  refundsOf,
} from './harness.js';

let app: FastifyInstance;

/** vet-service: create (or reuse) the payment of one consultation / lab booking (D-63). */
const vetPayment = (o: {
  referenceId?: string;
  referenceType?: 'CONSULTATION' | 'LAB_BOOKING';
  userId: string;
  amountPaise?: number;
  expiresInMs?: number;
}) =>
  call(app, 'POST', '/internal/payments/vet', {
    internal: true,
    payload: {
      referenceType: o.referenceType ?? 'CONSULTATION',
      referenceId: o.referenceId ?? randomUUID(),
      userId: o.userId,
      amountPaise: o.amountPaise ?? 29_900,
      currency: 'INR',
      expiresAt: new Date(Date.now() + (o.expiresInMs ?? 10 * 60_000)).toISOString(),
    },
  });

describe.skipIf(DB_URL === undefined)('vet-service fee payments (D-63)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('one payment per reference (idempotent), purpose VET_SERVICE + referenceType, no order', async () => {
    const user = customer();
    const referenceId = randomUUID();
    const a = data<Checkout>(await vetPayment({ referenceId, userId: user }));
    const b = data<Checkout>(await vetPayment({ referenceId, userId: user }));
    expect(b.paymentId).toBe(a.paymentId);
    expect(await paymentRow(app, a.paymentId)).toMatchObject({
      purpose: 'VET_SERVICE',
      referenceType: 'CONSULTATION',
      referenceId,
      orderId: null,
    });
    const other = await vetPayment({ referenceId, userId: user, amountPaise: 100 });
    expect(errorOf(other).details?.reason).toBe('REFERENCE_MISMATCH');
  });

  it('capture → payment.vet_service_captured.v1 only; expiry → vet_service_failed (final)', async () => {
    const user = customer();
    const p = data<Checkout>(await vetPayment({ userId: user }));
    expect((await payAndVerify(app, user, p.paymentId)).status).toBe('CAPTURED');
    const captured = await outboxEvents(app, 'payment.vet_service_captured.v1', p.paymentId);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.data).toMatchObject({ referenceType: 'CONSULTATION', amountPaise: 29_900 });
    expect(await outboxEvents(app, 'payment.captured.v1', p.paymentId)).toHaveLength(0);

    const late = data<Checkout>(await vetPayment({ userId: customer(), expiresInMs: 1_000 }));
    await new Promise((r) => setTimeout(r, 1_100));
    await app.diContainer.resolve('paymentsService').expireDue();
    const failed = await outboxEvents(app, 'payment.vet_service_failed.v1', late.paymentId);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data).toMatchObject({ final: true, errorCode: 'EXPIRED' });
  });

  it('vet.refund_requested.v1 refunds once (sourceRef) and reports payment.vet_service_refunded.v1', async () => {
    const user = customer();
    const referenceId = randomUUID();
    const p = data<Checkout>(await vetPayment({ referenceId, userId: user }));
    await payAndVerify(app, user, p.paymentId);
    const ask = {
      sourceRef: `consult:${referenceId}:refund`,
      paymentId: p.paymentId,
      referenceType: 'CONSULTATION',
      referenceId,
      amountPaise: 29_900,
      reason: 'TIMED_OUT VC-26-0001',
      requestedBy: null,
    };
    await deliver(app, 'vet.refund_requested.v1', ask);
    await deliver(app, 'vet.refund_requested.v1', ask);
    const rows = await refundsOf(app, p.paymentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orderId: null, referenceType: 'CONSULTATION', referenceId });
    await app.diContainer.resolve('refundsService').executeDue();
    const done = await outboxEvents(app, 'payment.vet_service_refunded.v1', p.paymentId);
    expect(done.at(-1)?.data).toMatchObject({ status: 'PROCESSED', referenceId });
    expect(await outboxEvents(app, 'payment.refund_processed.v1', p.paymentId)).toHaveLength(0);
  });

  it('a refund for another reference / an uncaptured payment fails for good (reported)', async () => {
    const user = customer();
    const p = data<Checkout>(await vetPayment({ userId: user }));
    const wrong = randomUUID();
    await deliver(app, 'vet.refund_requested.v1', {
      sourceRef: `consult:${wrong}:refund`,
      paymentId: p.paymentId,
      referenceType: 'CONSULTATION',
      referenceId: wrong,
      amountPaise: 29_900,
      reason: 'wrong reference',
      requestedBy: null,
    });
    const [r] = await refundsOf(app, p.paymentId);
    expect(r).toMatchObject({
      status: 'FAILED_FINAL',
      lastError: 'PAYMENT_NOT_FOUND_FOR_REFERENCE',
    });
    const out = await outboxEvents(app, 'payment.vet_service_refunded.v1', wrong);
    expect(out.at(-1)?.data).toMatchObject({ status: 'FAILED' });
  });
});
