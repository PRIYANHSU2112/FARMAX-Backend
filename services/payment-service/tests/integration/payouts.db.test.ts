import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MockPayouts } from '../../src/adapters/payouts.js';
import { DB_URL, buildTestApp, call, data, errorOf, outboxEvents } from './harness.js';

/** D-67 Phase 6: fund accounts (penny drop + name match), payouts (one per sourceRef), webhooks. */
describe.skipIf(DB_URL === undefined)('payouts against Postgres (mock RazorpayX)', () => {
  let app: FastifyInstance;
  const noRedis = { eval: () => Promise.reject(new Error('no redis in this test')) };

  beforeAll(async () => {
    // Payouts above ₹2,000 queue with low_balance in this suite.
    app = await buildTestApp({
      redis: noRedis,
      payoutProvider: new MockPayouts({
        MOCK_WEBHOOK_SECRET: 'mock-webhook-secret-not-for-production',
        MOCK_PAYOUT_BALANCE_PAISE: 200_000,
      }),
    });
  });
  afterAll(() => app.close());

  const fundAccount = (name: string, accountNumber = '123456789012') =>
    call(app, 'POST', '/internal/payouts/fund-accounts', {
      internal: true,
      payload: {
        ownerType: 'DRIVER',
        ownerId: randomUUID(),
        account: { type: 'BANK_ACCOUNT', name, ifsc: 'SBIN0001234', accountNumber },
      },
    });
  const verified = async () => {
    const res = await fundAccount('Sanaka Ramesh');
    expect(res.statusCode, res.body).toBe(200);
    return data<{ fundAccountId: string }>(res).fundAccountId;
  };
  const payout = (fundAccountId: string, sourceRef: string, amountPaise = 125_050) =>
    call(app, 'POST', '/internal/payouts', {
      internal: true,
      payload: { sourceType: 'LOGISTICS_STATEMENT', sourceRef, fundAccountId, amountPaise },
    });
  const webhook = (body: object) => {
    const raw = Buffer.from(JSON.stringify(body));
    const provider = app.diContainer.resolve('payoutProvider') as MockPayouts;
    return app.inject({
      method: 'POST',
      url: '/webhooks/razorpayx',
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': provider.signWebhook(raw),
        'x-razorpay-event-id': `evt_${randomUUID()}`,
      },
      payload: raw,
    });
  };

  it('fund accounts: verified with a name match; mismatch / invalid fail; only last 4 digits stored', async () => {
    const ok = data<{ fundAccountId: string; status: string; last4: string; nameMatch: boolean }>(
      await fundAccount('S. Ramesh'),
    );
    expect(ok).toMatchObject({ status: 'VERIFIED', last4: '9012', nameMatch: true });
    const row = await app.diContainer
      .resolve('db')
      .paymentFundAccount.findUniqueOrThrow({ where: { id: ok.fundAccountId } });
    expect(JSON.stringify(row)).not.toContain('123456789012');
    expect(data(await fundAccount('Ramesh MISMATCH'))).toMatchObject({
      status: 'FAILED',
      failureReason: 'NAME_MISMATCH',
    });
    expect(data(await fundAccount('Sanaka Ramesh', '123456780000'))).toMatchObject({
      status: 'FAILED',
      failureReason: 'INVALID_ACCOUNT',
    });
    const events = await outboxEvents(
      app,
      'payout.fund_account_status_changed.v1',
      ok.fundAccountId,
    );
    expect(events.map((e) => (e.data as { status: string }).status)).toEqual(['VERIFIED']);
    expect(
      data(await call(app, 'GET', '/internal/payouts/ifsc/SBIN0001234', { internal: true })),
    ).toMatchObject({
      bank: 'Mock Bank',
    });
    expect((await fundAccount('x', '1')).statusCode).toBe(422);
  });

  it('payout x10 with one sourceRef → one payout, processed once; reuse with another amount → 409', async () => {
    const fa = await verified();
    const ref = `lgx-stmt:${randomUUID()}:1`;
    const res = await Promise.all(Array.from({ length: 10 }, () => payout(fa, ref)));
    expect(res.every((r) => r.statusCode === 200)).toBe(true);
    const ids = new Set(res.map((r) => data<{ payoutId: string }>(r).payoutId));
    expect(ids.size).toBe(1);
    const [payoutId = ''] = [...ids];
    expect(
      data(await call(app, 'GET', `/internal/payouts/${payoutId}`, { internal: true })),
    ).toMatchObject({
      status: 'PROCESSED',
      amountPaise: 125_050,
      mode: 'IMPS',
    });
    const events = await outboxEvents(app, 'payout.status_changed.v1', ref);
    expect(events.map((e) => (e.data as { status: string }).status)).toEqual(['PROCESSED']);
    expect(errorOf(await payout(fa, ref, 99_999)).details?.reason).toBe('SOURCE_REF_REUSED');
    const unverified = data<{ fundAccountId: string }>(
      await fundAccount('Ramesh MISMATCH'),
    ).fundAccountId;
    expect(errorOf(await payout(unverified, `lgx-stmt:${randomUUID()}:1`)).details?.reason).toBe(
      'FUND_ACCOUNT_NOT_VERIFIED',
    );
  });

  it('low balance queues; webhooks move it forward only (late PROCESSING ignored, REVERSED after PROCESSED)', async () => {
    const fa = await verified();
    const ref = `lgx-stmt:${randomUUID()}:1`;
    const queued = data<{ payoutId: string; status: string; statusReason: string }>(
      await payout(fa, ref, 500_000),
    );
    expect(queued).toMatchObject({ status: 'QUEUED', statusReason: 'low_balance' });
    const row = await app.diContainer
      .resolve('db')
      .paymentPayout.findUniqueOrThrow({ where: { id: queued.payoutId } });
    const entity = (status: string) => ({
      entity: 'event',
      event: `payout.${status}`,
      payload: {
        payout: {
          entity: { id: row.providerPayoutId, status, reference_id: row.id, utr: 'UTR123' },
        },
      },
    });
    for (const s of ['processed', 'processing', 'reversed'])
      expect((await webhook(entity(s))).statusCode).toBe(200);
    expect((await webhook({ event: 'payout.processed' })).statusCode).toBe(200);
    const bad = await app.inject({
      method: 'POST',
      url: '/webhooks/razorpayx',
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': 'a'.repeat(64) },
      payload: '{}',
    });
    expect(bad.statusCode).toBe(401);
    await app.diContainer.resolve('webhooksService').processPending();
    const events = await outboxEvents(app, 'payout.status_changed.v1', ref);
    expect(events.map((e) => (e.data as { status: string }).status)).toEqual([
      'QUEUED',
      'PROCESSED',
      'REVERSED',
    ]);
    expect(
      data(await call(app, 'GET', `/internal/payouts/${row.id}`, { internal: true })),
    ).toMatchObject({
      status: 'REVERSED',
      utr: 'UTR123',
    });
  });
});
