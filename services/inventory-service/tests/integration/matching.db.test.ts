import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, staff } from './harness.js';

let app: FastifyInstance;

describe.skipIf(DB_URL === undefined)('match rate against Postgres (D-76 #12)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('primary node = most lines (ties → lower id); a split or off-node line does not match', async () => {
    // A random far-future day, so reruns and other tests never share the range.
    const day = new Date(Date.UTC(2040, 0, 1) + Math.floor(Math.random() * 15_000) * 86_400_000);
    const [a, b] = [randomUUID(), randomUUID()].sort() as [string, string];
    const [v1, v2, v3] = [randomUUID(), randomUUID(), randomUUID()];
    const db = app.diContainer.resolve('db');
    const reserve = async (
      h: number,
      status: 'COMMITTED' | 'RELEASED' | 'EXPIRED',
      lines: [string, string][],
    ) => {
      const id = randomUUID();
      await db.stockReservation.create({
        data: {
          id,
          orderRef: `it-${id}`,
          idempotencyKey: `it-${id}`,
          requestHash: 'x'.repeat(64),
          status,
          pinCode: '534001',
          expiresAt: day,
          createdAt: new Date(day.getTime() + h * 3_600_000),
          lines: {
            create: lines.map(([warehouseId, variantId]) => ({ warehouseId, variantId, qty: 2 })),
          },
        },
      });
    };
    // Primary a: v1, v2 match; v3 (at b) does not.
    await reserve(1, 'COMMITTED', [
      [a, v1],
      [a, v2],
      [b, v3],
    ]);
    // Primary b (2 rows): v1 split over a and b does not match; v2 does.
    await reserve(2, 'RELEASED', [
      [b, v1],
      [a, v1],
      [b, v2],
    ]);
    // Tie → a (lower id): v1 matches, v2 does not.
    await reserve(3, 'EXPIRED', [
      [a, v1],
      [b, v2],
    ]);

    const rows = await app.diContainer
      .resolve('reservationsRepository')
      .matching(day, new Date(day.getTime() + 86_400_000));
    expect(rows.sort((x, y) => x.warehouseId.localeCompare(y.warehouseId))).toEqual([
      { warehouseId: a, lines: 5, matched: 3 },
      { warehouseId: b, lines: 2, matched: 1 },
    ]);

    // The route: UTC midnight is 05:30 IST on the same date.
    const d = day.toISOString().slice(0, 10);
    const url = `/admin/inventory/metrics/matching?from=${d}&to=${d}`;
    const res = await call(app, 'GET', url, { user: staff('inventory.view') });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ data: { metrics: { key: string; value: number | null }[] } }>().data;
    expect(body.metrics.find((m) => m.key === 'matchRate')?.value).toBe(57.1);
    expect((await call(app, 'GET', url, { user: staff() })).statusCode).toBe(403);
  });
});
