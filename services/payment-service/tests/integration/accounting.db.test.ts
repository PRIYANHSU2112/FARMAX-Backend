import { randomUUID } from 'node:crypto';

import { feedCursor } from '@farmx/common/feeds';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DB_URL,
  INTERNAL_TOKEN,
  buildTestApp,
  createPayment,
  customer,
  data,
  deliver,
  payAndVerify,
  paymentRow,
  refundsOf,
} from './harness.js';

let app: FastifyInstance;
interface Item {
  id: string;
  provider?: string;
  capturedPaise?: number;
  amountPaise?: number;
  payment?: { provider: string; purpose: string; userId: string };
}
const START = feedCursor({
  at: new Date(Date.now() - 1_000),
  id: '00000000-0000-0000-0000-000000000000',
});
const read = async (path: string, token: string | null = INTERNAL_TOKEN) =>
  app.inject({
    method: 'GET',
    url: `/internal/${path}/accounting?limit=500&after=${START}`,
    headers: token === null ? {} : { 'x-internal-token': token },
  });

describe.skipIf(DB_URL === undefined)('D-84: accounting-service reads payments and refunds', () => {
  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(() => app.close());

  it('only money that moved, with how it came in, and nothing about the card or bank', async () => {
    const user = customer();
    const open = await createPayment(app, { userId: user });
    const paid = await createPayment(app, { userId: user });
    await payAndVerify(app, user, paid.paymentId);
    const row = await paymentRow(app, paid.paymentId);

    const captures = await read('payments');
    const items = data<{ items: Item[] }>(captures).items;
    expect(items.find((i) => i.id === open.paymentId)).toBeUndefined();
    expect(items.find((i) => i.id === paid.paymentId)).toMatchObject({
      purpose: 'ORDER',
      provider: 'MOCK',
      capturedPaise: Number(row.capturedPaise),
      userId: user,
    });
    expect(captures.body).not.toMatch(/card|vpa|bank_account|contact/i);

    await deliver(app, 'order.refund_requested.v1', {
      sourceRef: `reject:${randomUUID()}`,
      orderId: row.orderId ?? '',
      paymentId: paid.paymentId,
      amountPaise: 10_000,
      reason: 'IT refund',
      isSystem: true,
      requestedBy: null,
    });
    const [refund] = await refundsOf(app, paid.paymentId);
    const before = data<{ items: Item[] }>(await read('refunds')).items;
    expect(before.some((r) => r.id === refund?.id)).toBe(refund?.status === 'PROCESSED');
    await app.diContainer.resolve('db').refund.updateMany({
      where: { id: refund?.id ?? '' },
      data: { status: 'PROCESSED', processedAt: new Date() },
    });
    const after = data<{ items: Item[] }>(await read('refunds')).items;
    expect(after.find((r) => r.id === refund?.id)).toMatchObject({
      amountPaise: 10_000,
      payment: { provider: 'MOCK', purpose: 'ORDER', userId: user },
    });
  });

  it('needs the service token', async () => {
    for (const path of ['payments', 'refunds'])
      expect((await read(path, null)).statusCode).toBe(401);
  });
});
