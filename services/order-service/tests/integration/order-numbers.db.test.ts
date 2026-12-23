import { randomInt, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { nextYearlyNo } from '../../src/features/orders/orders.numbers.repository.js';
import { DB_URL, app, startOrdersApp } from './orders.harness.js';

/** Numbers when rows exist that never went through the counter (imports, demo data). */
describe.skipIf(DB_URL === undefined)('order, return and credit-note request numbers', () => {
  // A year no real document uses, so the test does not depend on what the database holds.
  const yy = randomInt(50, 99);
  const at = new Date(Date.UTC(2000 + yy, 5, 1));
  const db = () => app.diContainer.resolve('db');
  const next = (kind: 'ORD' | 'RET' | 'CNR') =>
    app.diContainer.resolve('runInTransaction')((tx) => nextYearlyNo(tx, kind, at));
  const stored = (n: number) =>
    db().orderReturn.create({
      data: {
        id: randomUUID(),
        returnNo: `RET-${yy}-${String(n).padStart(7, '0')}`,
        type: 'CUSTOMER_RETURN',
        orderId: randomUUID(),
        orderNo: 'ORD-IT-NUMBERS',
        shipmentId: randomUUID(),
        userId: randomUUID(),
        reasonCode: 'OTHER',
      },
    });

  beforeAll(async () => {
    await startOrdersApp();
  });
  afterAll(async () => {
    await db().orderReturn.deleteMany({ where: { orderNo: 'ORD-IT-NUMBERS' } });
    await db().orderSequence.deleteMany({ where: { year: yy } });
    await app.close();
  });

  it('jumps past stored numbers when the counter is behind, then counts on', async () => {
    await stored(1);
    await stored(12);
    expect(await next('RET')).toBe(`RET-${yy}-0000013`);
    expect(await next('RET')).toBe(`RET-${yy}-0000014`);
  });

  it('gives different numbers to concurrent transactions', async () => {
    await db().orderSequence.deleteMany({ where: { kind: 'RET', year: yy } });
    const got = await Promise.all(Array.from({ length: 5 }, () => next('RET')));
    expect(new Set(got).size).toBe(5);
    expect(got).not.toContain(`RET-${yy}-0000001`);
    expect(got).not.toContain(`RET-${yy}-0000012`);
  });

  it('starts at 1 for every series', async () => {
    for (const kind of ['ORD', 'CNR'] as const) {
      expect(await next(kind)).toBe(`${kind}-${yy}-0000001`);
      expect(await next(kind)).toBe(`${kind}-${yy}-0000002`);
    }
  });
});
