import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { GatewaySettlement, GatewaySettlementLine } from '../../src/adapters/gateway.js';
import {
  DB_URL,
  buildTestApp,
  call,
  createPayment,
  customer,
  data,
  payAndVerify,
  paymentRow,
} from './harness.js';

const DAY = 86_400_000;
const PATH = '/internal/payments/settlements';

/** A gateway that settles what the test says. */
const gateway = {
  name: 'RAZORPAY',
  heads: [] as GatewaySettlement[],
  lines: new Map<string, GatewaySettlementLine[]>(),
  asked: 0,
  settlements(from: Date, to: Date) {
    return Promise.resolve(this.heads.filter((h) => h.at >= from && h.at <= to));
  },
  settlementLines() {
    this.asked += 1;
    return Promise.resolve(this.lines);
  },
};
const line = (entityId: string, grossPaise: number, over: object = {}): GatewaySettlementLine => {
  const feePaise = grossPaise > 0 ? Math.round(grossPaise * 0.02) : 0;
  return {
    entityId,
    type: grossPaise > 0 ? 'payment' : 'refund',
    grossPaise,
    feePaise,
    taxPaise: Math.round(feePaise * 0.18),
    at: new Date(),
    method: 'upi',
    description: null,
    disputeId: null,
    ...over,
  };
};
const settle = (lines: GatewaySettlementLine[], over: Partial<GatewaySettlement> = {}) => {
  const head: GatewaySettlement = {
    id: `setl_${randomUUID().replaceAll('-', '').slice(0, 14)}`,
    status: 'PROCESSED',
    amountPaise: lines.reduce((n, l) => n + l.grossPaise - l.feePaise - l.taxPaise, 0),
    utr: 'UTR1',
    at: new Date(),
    ...over,
  };
  gateway.heads.push(head);
  gateway.lines.set(head.id, lines);
  return head;
};

interface Saved {
  id: string;
  providerSettlementId: string;
  status: string;
  amountPaise: number;
  feePaise: number;
  taxPaise: number;
  updatedAt: string;
}

describe.skipIf(DB_URL === undefined)('D-84: what the gateway paid into the bank', () => {
  let mock: FastifyInstance;
  let app: FastifyInstance;
  beforeAll(async () => {
    mock = await buildTestApp();
    app = await buildTestApp({ gateway });
  });
  afterAll(async () => {
    await Promise.all([mock.close(), app.close()]);
  });

  const get = async <T>(path: string, a = app) => {
    const res = await call(a, 'GET', `${PATH}${path}`, { internal: true });
    expect(res.statusCode, res.body).toBe(200);
    return data<T>(res);
  };
  const saved = async (settlementNo: string, a = app) =>
    a.diContainer
      .resolve('db')
      .paymentSettlement.findUniqueOrThrow({ where: { providerSettlementId: settlementNo } });
  /** A captured payment with a gateway id of its own. */
  const paid = async (amountPaise: number, daysAgo = 3) => {
    const user = customer();
    const p = await createPayment(mock, { userId: user, amountPaise });
    await payAndVerify(mock, user, p.paymentId);
    await mock.diContainer.resolve('db').payment.update({
      where: { id: p.paymentId },
      data: { capturedAt: new Date(Date.now() - daysAgo * DAY) },
    });
    return paymentRow(mock, p.paymentId);
  };

  it('mock: money older than two days arrives once, with charges, and is linked', async () => {
    const [old, fresh] = [await paid(100_000), await paid(200_000, 1)];
    const service = mock.diContainer.resolve('settlementsService');
    await Promise.all([service.pull(), service.pull()]);
    const row = await paymentRow(mock, old.id);
    expect(row.settlementId).not.toBeNull();
    expect(row.updatedAt).toEqual(old.updatedAt);
    expect((await paymentRow(mock, fresh.id)).settlementId).toBeNull();
    const all = await mock.diContainer
      .resolve('db')
      .paymentSettlementLine.findMany({ where: { refId: old.id } });
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ grossPaise: 100_000n, feePaise: 2_000n, taxPaise: 360n });
  });

  it('pull: lines are tied to our payments; reading it again changes nothing', async () => {
    const p = await paid(500_000);
    const head = settle([line(p.providerPaymentId ?? '', 500_000)]);
    const service = app.diContainer.resolve('settlementsService');
    await service.pull();
    const first = await saved(head.id);
    expect(first).toMatchObject({
      status: 'PROCESSED',
      paymentsPaise: 500_000n,
      paymentsCount: 1,
      feePaise: 10_000n,
      taxPaise: 1_800n,
      amountPaise: 488_200n,
    });
    expect((await paymentRow(app, p.id)).settlementId).toBe(first.id);
    const asked = gateway.asked;
    await service.pull();
    expect(gateway.asked).toBe(asked);
    // A range somebody asked for is read again, and is still not a change.
    await call(app, 'POST', `${PATH}/pull`, {
      internal: true,
      payload: { from: new Date(Date.now() - DAY), to: new Date(Date.now() + DAY) },
    });
    expect(gateway.asked).toBe(asked + 1);
    expect((await saved(head.id)).updatedAt).toEqual(first.updatedAt);

    const { items } = await get<{ items: { entityId: string; netPaise: number }[] }>(
      `/${first.id}/lines`,
    );
    expect(items).toMatchObject([{ entityId: p.providerPaymentId, netPaise: 488_200 }]);
    const feed = await get<{ items: Saved[] }>(
      `/accounting?limit=500&after=${new Date(first.updatedAt.getTime() - 1).toISOString()}_00000000-0000-0000-0000-000000000000`,
    );
    expect(feed.items.find((i) => i.id === first.id)).toMatchObject({
      providerSettlementId: head.id,
      amountPaise: 488_200,
    });
  });

  it('a transfer the bank refused gives the payments back to the waiting list', async () => {
    const p = await paid(300_000, 7);
    const before = await get<{
      payments: { count: number; lateCount: number };
      onTheWay: { bookedPaise: number };
    }>('/summary');
    const head = settle([line(p.providerPaymentId ?? '', 300_000)], { status: 'CREATED' });
    const service = app.diContainer.resolve('settlementsService');
    await service.pull();
    const onTheWay = await get<{
      payments: { count: number };
      onTheWay: { count: number; bookedPaise: number };
    }>('/summary');
    expect(onTheWay.payments.count).toBe(before.payments.count - 1);
    expect(onTheWay.onTheWay.count).toBeGreaterThanOrEqual(1);
    // The whole payment, before the charges: what the books still count as on its way.
    expect(onTheWay.onTheWay.bookedPaise).toBe(before.onTheWay.bookedPaise + 300_000);
    head.status = 'FAILED';
    gateway.lines.delete(head.id);
    await service.pull();
    expect((await paymentRow(app, p.id)).settlementId).toBeNull();
    const after = await get<{ payments: { count: number; lateCount: number } }>('/summary');
    expect(after.payments).toMatchObject(before.payments);
    const { failed } = await get<{ failed: { providerSettlementId: string }[] }>('/attention');
    expect(failed.map((f) => f.providerSettlementId)).toContain(head.id);
    const waiting = await get<{ items: { id: string; no: string; amountPaise: number }[] }>(
      '/waiting?limit=200',
    );
    expect(waiting.items.find((i) => i.id === p.id)).toMatchObject({
      no: p.paymentNo,
      amountPaise: 300_000,
    });
  });

  it('unknown payments, disputes and other amounts are listed for a person', async () => {
    const p = await paid(80_000);
    const [unknown, dispute] = [
      `pay_${randomUUID().slice(0, 13)}`,
      `adj_${randomUUID().slice(0, 13)}`,
    ];
    settle([
      line(p.providerPaymentId ?? '', 90_000),
      line(unknown, 50_000),
      line(dispute, -10_000, {
        type: 'adjustment',
        disputeId: 'disp_1',
        description: 'Chargeback',
      }),
    ]);
    await app.diContainer.resolve('settlementsService').pull();
    const { unmatched } = await get<{
      unmatched: { entityId: string; grossPaise: number; expectedPaise: number | null }[];
    }>('/attention');
    const of = (id: string | null) => unmatched.find((u) => u.entityId === id);
    expect(of(p.providerPaymentId)).toMatchObject({ grossPaise: 90_000, expectedPaise: 80_000 });
    expect(of(unknown)).toMatchObject({ expectedPaise: null });
    expect(of(dispute)).toMatchObject({ grossPaise: -10_000, disputeId: 'disp_1' });
  });

  it('a report file does the same job, all of it or nothing', async () => {
    const p = await paid(100_000);
    const no = `setl_${randomUUID().slice(0, 13)}`;
    const report = (paidOut: string) =>
      [
        'entity_id,type,debit,credit,amount,tax,created_at,settled_at,settlement_id,settlement_utr',
        `${p.providerPaymentId ?? ''},payment,0,976.4,1000,3.6,14-07-2026,16-07-2026,${no},UTRFILE`,
        `${no},settlement,${paidOut},0,${paidOut},0,16-07-2026,16-07-2026,${no},UTRFILE`,
      ].join('\n');
    const upload = (text: string) =>
      call(app, 'POST', `${PATH}/import`, {
        internal: true,
        payload: { content: Buffer.from(text).toString('base64') },
      });
    const wrong = await upload(report('900'));
    expect(wrong.statusCode).toBe(422);
    expect(wrong.body).toContain('add up to ₹976.4, but ₹900 was paid');
    expect((await paymentRow(app, p.id)).settlementId).toBeNull();
    expect(data(await upload(report('976.4')))).toEqual({ settlements: 1, saved: 1 });
    expect(data(await upload(report('976.4')))).toEqual({ settlements: 1, saved: 0 });
    expect(await saved(no)).toMatchObject({ source: 'FILE', utr: 'UTRFILE', feePaise: 2_000n });
    expect((await paymentRow(app, p.id)).settlementId).not.toBeNull();
    expect((await upload('Date,Narration\n1,2')).statusCode).toBe(422);
  });

  it('needs the service token and refuses more than 31 days', async () => {
    for (const path of ['/accounting', '/summary', '/attention', '/waiting'])
      expect((await call(app, 'GET', `${PATH}${path}`)).statusCode).toBe(401);
    const wide = await call(app, 'POST', `${PATH}/pull`, {
      internal: true,
      payload: { from: '2026-01-01', to: '2026-03-01' },
    });
    expect(wide.statusCode).toBe(422);
  });
});
