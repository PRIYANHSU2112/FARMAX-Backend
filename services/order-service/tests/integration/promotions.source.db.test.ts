import { randomUUID } from 'node:crypto';

import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

/**
 * D-79 P8: promotions owned by another service (`sourceRef`, vendor liquidation `liq:<id>`), through
 * the real internal routes. Same DB rule as the other order DB tests (local DB, never Neon):
 *   ORDER_IT_DATABASE_URL=postgresql://farmx:farmx@127.0.0.1:5433/farmx pnpm --filter @farmx/order-service test
 */
const DB_URL = process.env.ORDER_IT_DATABASE_URL;
const TOKEN = 'it-internal-token-0123456789abcdef0123456789';
const headers = { 'x-internal-token': TOKEN };
const actorUserId = randomUUID();
const ref = `liq:${randomUUID()}`;
const vendorId = randomUUID();
const variantA = randomUUID();
const variantB = randomUUID();

const body = (targetId: string, days = 5) => ({
  actorUserId,
  activate: true,
  promotion: {
    title: 'Clearance test',
    kind: 'LINE_OFFER',
    benefitType: 'PERCENTAGE',
    percentage: 20,
    maxDiscountAmount: 500,
    scope: 'VARIANT',
    startAt: new Date(Date.now() - 60_000).toISOString(),
    endAt: new Date(Date.now() + days * 86_400_000).toISOString(),
    isAutoApply: true,
    fundedByVendorId: vendorId,
    targets: [{ targetType: 'VARIANT', targetId }],
  },
});

describe.skipIf(DB_URL === undefined)('promotions by source (D-79 P8)', () => {
  let app: FastifyInstance;
  const ids: string[] = [];

  beforeAll(async () => {
    app = await buildApp({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: DB_URL,
      INTERNAL_SERVICE_TOKEN: TOKEN,
    });
    app.diContainer.register({
      redis: asValue({
        eval: () => Promise.reject(new Error('down')),
        mget: () => Promise.resolve([null, null]),
      } as never),
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.diContainer.resolve('db').promotion.deleteMany({ where: { id: { in: ids } } });
    await app.close();
  });

  it('creates once and activates; a retry (even concurrent) returns the same promotion', async () => {
    const [a, b] = await Promise.all([
      app.inject({
        method: 'PUT',
        url: `/internal/promotions/by-source/${ref}`,
        headers,
        payload: body(variantA),
      }),
      app.inject({
        method: 'PUT',
        url: `/internal/promotions/by-source/${ref}`,
        headers,
        payload: body(variantA),
      }),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    const one = a.json<{ data: { id: string; status: string } }>().data;
    ids.push(one.id);
    expect(b.json<{ data: { id: string } }>().data.id).toBe(one.id);
    expect(one.status).toBe('ACTIVE');
    // D-84: a clearance offer is the vendor's own; its share comes off the vendor's rate.
    expect(
      await app.diContainer.resolve('db').promotion.findUnique({
        where: { id: one.id },
        select: { fundedByVendorId: true },
      }),
    ).toEqual({ fundedByVendorId: vendorId });
  });

  it('pauses, resumes (no-op when already there) and archives', async () => {
    const to = async (status: string) =>
      (
        await app.inject({
          method: 'POST',
          url: `/internal/promotions/by-source/${ref}/status`,
          headers,
          payload: { actorUserId, to: status, reason: 'Vendor asked' },
        })
      ).json<{ data: { status: string } }>().data.status;
    expect(await to('PAUSED')).toBe('PAUSED');
    expect(await to('PAUSED')).toBe('PAUSED');
    expect(await to('ACTIVE')).toBe('ACTIVE');
    expect(await to('ARCHIVED')).toBe('ARCHIVED');
  });

  it('usage is zero without redemptions; unknown refs 404; no token 401', async () => {
    const usage = await app.inject({
      method: 'POST',
      url: '/internal/promotions/usage',
      headers,
      payload: { sourceRefs: [ref] },
    });
    expect(usage.json<{ data: unknown[] }>().data).toMatchObject([
      { sourceRef: ref, units: 0, discount: '0.00' },
    ]);
    const missing = await app.inject({
      method: 'POST',
      url: `/internal/promotions/by-source/liq:${randomUUID()}/status`,
      headers,
      payload: { actorUserId, to: 'PAUSED', reason: 'Vendor asked' },
    });
    expect(missing.statusCode).toBe(404);
    const anon = await app.inject({
      method: 'PUT',
      url: `/internal/promotions/by-source/liq:${randomUUID()}`,
      payload: body(variantB),
    });
    expect(anon.statusCode).toBe(401);
  });

  it('refuses a bad source ref', async () => {
    const bad = await app.inject({
      method: 'PUT',
      url: '/internal/promotions/by-source/LIQ_bad',
      headers,
      payload: body(variantB),
    });
    expect(bad.statusCode).toBe(422);
  });
});
