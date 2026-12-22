import { randomInt, randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DOC_COLUMN, type DocKind, docNo } from '../../src/features/stock/stock.rules.js';
import { DB_URL, buildTestApp } from './harness.js';

/** Document numbers when rows exist that never went through the counter (imports, demo data). */
describe.skipIf(DB_URL === undefined)('document numbers against Postgres', () => {
  let app: FastifyInstance;
  // A period no real document uses, so the test does not depend on what the database holds.
  const period = randomInt(5000, 9999);
  const db = () => app.diContainer.resolve('db');
  const next = (kind: DocKind, p = period) =>
    app.diContainer.resolve('runInTransaction')((tx) =>
      app.diContainer
        .resolve('stockRepository')
        .nextFreeDocNo(tx, kind, p, (n) => docNo(kind, p, n)),
    );
  const batch = (batchNo: string) =>
    db().wmsPickBatch.create({
      data: { batchNo, warehouseId: randomUUID(), createdBy: randomUUID() },
    });

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await db().wmsPickBatch.deleteMany({ where: { batchNo: { startsWith: `B-${period}-` } } });
    await db().wmsSequence.deleteMany({ where: { period } });
    await app.close();
  });

  it('jumps past stored numbers when the counter is behind, then counts on', async () => {
    await batch(docNo('B', period, 1));
    await batch(docNo('B', period, 2));
    await batch(docNo('B', period, 12));
    expect(await next('B')).toBe(docNo('B', period, 13));
    expect(await next('B')).toBe(docNo('B', period, 14));
  });

  it('gives different numbers to concurrent transactions', async () => {
    await db().wmsSequence.deleteMany({ where: { kind: 'B', period } });
    const got = await Promise.all(Array.from({ length: 5 }, () => next('B')));
    expect(new Set(got).size).toBe(5);
    expect(got).not.toContain(docNo('B', period, 1));
    expect(got).not.toContain(docNo('B', period, 12));
  });

  it('starts at 1 and reads an existing column for every series', async () => {
    for (const kind of Object.keys(DOC_COLUMN) as DocKind[]) {
      if (kind === 'B') continue;
      expect(await next(kind), kind).toBe(docNo(kind, period, 1));
      expect(await next(kind), kind).toBe(docNo(kind, period, 2));
    }
  });

  it('every mapped column exists (the jump query runs)', async () => {
    const cols = await db().$queryRaw<{ t: string; c: string }[]>`
      SELECT table_name AS t, column_name AS c FROM information_schema.columns
      WHERE table_schema = current_schema()`;
    const have = new Set(cols.map((x) => `${x.t}.${x.c}`));
    const missing = Object.values(DOC_COLUMN).filter((x) => x !== null && !have.has(x.join('.')));
    expect(missing).toEqual([]);
  });
});
