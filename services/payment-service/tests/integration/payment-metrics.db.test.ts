import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, createPayment, customer, data, staff } from './harness.js';

let app: FastifyInstance;

describe.skipIf(DB_URL === undefined)('payment metrics against Postgres (D-76 #49)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('rails: one attempt per gateway id; open attempts and wallet debits left out; limit failures', async () => {
    const { paymentId } = await createPayment(app, { userId: customer() });
    // A random far-future day, so reruns and other tests never share the range.
    const day = new Date(Date.UTC(2040, 0, 1) + Math.floor(Math.random() * 15_000) * 86_400_000);
    const at = (h: number) => new Date(day.getTime() + h * 3_600_000);
    const id = () => `pay_it_${randomUUID()}`;
    const [p1, p2, p3, p4, p5, p6] = [id(), id(), id(), id(), id(), id()];
    const rows: [string, string, string | null, string | null, string | null, string, Date][] = [
      [p1, 'created', 'upi', null, null, 'webhook', at(1)],
      [p1, 'captured', 'upi', null, null, 'verify', at(1)],
      [
        p2,
        'failed',
        'upi',
        'BAD_REQUEST_ERROR',
        'UPI transaction limit exceeded',
        'webhook',
        at(2),
      ],
      [p3, 'failed', 'upi', 'GATEWAY_ERROR', 'Bank down', 'webhook', at(3)],
      [p3, 'captured', 'upi', null, null, 'reconcile', at(3)],
      [p4, 'failed', 'card', 'BAD_REQUEST_ERROR', 'Card declined', 'verify', at(4)],
      [p5, 'captured', 'wallet', null, null, 'wallet', at(5)],
      [p6, 'authorized', 'netbanking', null, null, 'webhook', at(6)],
    ];
    const db = app.diContainer.resolve('db');
    for (const [pid, status, method, code, reason, source, createdAt] of rows)
      await db.paymentAttempt.create({
        data: {
          paymentId,
          providerPaymentId: pid,
          status,
          method,
          errorCode: code,
          errorReason: reason,
          source,
          createdAt,
        },
      });

    const rails = await app.diContainer
      .resolve('paymentsRepository')
      .rails(day, new Date(day.getTime() + 86_400_000));
    expect(rails.sort((a, b) => a.method.localeCompare(b.method))).toEqual([
      { method: 'card', ok: 0, failed: 1, limitFailures: 0 },
      { method: 'netbanking', ok: 0, failed: 0, limitFailures: 0 },
      { method: 'upi', ok: 2, failed: 1, limitFailures: 1 },
    ]);

    // The route: India day of `day` (UTC midnight = 05:30 IST, same date).
    const d = day.toISOString().slice(0, 10);
    const url = `/admin/payments/metrics?from=${d}&to=${d}`;
    const res = await call(app, 'GET', url, { user: staff('payments.view') });
    expect(res.statusCode).toBe(200);
    const body = data<{ metrics: { key: string; value: number | null }[] }>(res);
    const v = (k: string) => body.metrics.find((x) => x.key === k)?.value;
    expect(v('paymentSuccess')).toBe(50);
    expect(v('upiSuccess')).toBe(66.7);
    expect(v('cardSuccess')).toBe(0);
    expect(v('netbankingSuccess')).toBeNull();
    expect(v('upiLimitFailures')).toBe(1);
    expect((await call(app, 'GET', url, { user: staff() })).statusCode).toBe(403);
  });

  it('#74 refund approval and failed-refund SLA: entry day, one working day, open counted now', async () => {
    const { paymentId } = await createPayment(app, { userId: customer() });
    // A Monday in 2040+ so no other row shares the dates (2040-01-02 is a Monday).
    const monday = new Date(
      Date.UTC(2040, 0, 2) + Math.floor(Math.random() * 2000) * 7 * 86_400_000,
    );
    const ist = (day: number, hhmm: string) =>
      new Date(
        `${new Date(monday.getTime() + day * 86_400_000).toISOString().slice(0, 10)}T${hhmm}:00+05:30`,
      );
    const from = monday.toISOString().slice(0, 10);
    const sla = async (path: string) => {
      const res = await call(app, 'GET', `/admin/refunds${path}?from=${from}&to=${from}`, {
        user: staff('payments.view'),
      });
      expect(res.statusCode, res.body).toBe(200);
      return data<{
        entered: number;
        inSla: number;
        missed: number;
        inSlaPct: number | null;
        open: number;
      }>(res);
    };
    const [a0, f0] = [await sla('/sla'), await sla('/failed/sla')];
    const db = app.diContainer.resolve('db');
    const refund = (d: Record<string, unknown>) =>
      db.refund.create({
        data: {
          refundNo: `RF-IT-${randomUUID().slice(0, 12)}`,
          paymentId,
          orderId: randomUUID(),
          sourceRef: `it-sla-${randomUUID()}`,
          amountPaise: 100n,
          reason: 'SLA test',
          ...d,
        } as never,
      });
    const approver = randomUUID();
    await refund({
      status: 'APPROVED',
      createdAt: ist(0, '10:00'),
      approvedBy: approver,
      approvedAt: ist(0, '12:00'),
    });
    await refund({
      status: 'APPROVED',
      createdAt: ist(0, '10:00'),
      approvedBy: approver,
      approvedAt: ist(2, '10:00'),
    });
    await refund({ status: 'PENDING_APPROVAL', createdAt: ist(0, '11:00') });
    await refund({ status: 'APPROVED', createdAt: ist(0, '11:00') }); // under the limit: never queued
    await refund({ status: 'FAILED_FINAL', createdAt: ist(0, '09:00'), failedAt: ist(0, '10:00') });
    await refund({
      status: 'CLOSED',
      createdAt: ist(0, '09:00'),
      failedAt: ist(0, '10:00'),
      updatedAt: ist(0, '12:00'),
    });

    const a = await sla('/sla');
    expect([a.entered, a.inSla, a.missed, a.inSlaPct]).toEqual([3, 1, 1, 50]);
    expect(a.open - a0.open).toBe(1);
    const f = await sla('/failed/sla');
    expect([f.entered, f.inSla, f.missed]).toEqual([2, 1, 0]);
    expect(f.open - f0.open).toBe(1);
    const denied = await call(app, 'GET', `/admin/refunds/sla?from=${from}&to=${from}`, {
      user: staff(),
    });
    expect(denied.statusCode).toBe(403);
  });
});
