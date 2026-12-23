import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Entry } from '../../src/features/ledger/index.js';
import { DB_URL, buildTestApp, call, data, finance } from './harness.js';

/** p95 < 200 ms with 6,000 entries over 6 months (a rebuild removes them again). */
describe.skipIf(DB_URL === undefined)('accounting p95', () => {
  let app: FastifyInstance;
  let bank = '';
  const user = finance();

  beforeAll(async () => {
    app = await buildTestApp();
    const accounts = data<{ id: string; systemKey: string | null }[]>(
      await call(app, 'GET', '/accounts', { user }),
    );
    const idOf = (key: string) => accounts.find((a) => a.systemKey === key)?.id ?? '';
    bank = idOf('BANK');
    const { ledgerService, runInTransaction } = app.diContainer.cradle;
    const line = { partyId: null, gstin: null, warehouseId: null, note: null };
    const entries = Array.from({ length: 6_000 }, (_, i): Entry => ({
      sourceType: 'MANUAL',
      sourceKey: `load:${randomUUID()}`,
      sourceNo: null,
      entryDate: `2026-${String(4 + (i % 6)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`,
      narration: 'Load test',
      postedBy: null,
      lines: [
        { ...line, accountId: idOf('RENT'), debitPaise: 100 + i, creditPaise: 0 },
        { ...line, accountId: bank, debitPaise: 0, creditPaise: 100 + i },
      ],
    }));
    for (let i = 0; i < entries.length; i += 1_000)
      await runInTransaction((tx) => ledgerService.post(tx, entries.slice(i, i + 1_000)));
  }, 60_000);
  afterAll(async () => {
    expect(
      (
        await call(app, 'POST', '/rebuild', {
          user,
          payload: { reason: 'Remove the load test entries' },
        })
      ).statusCode,
    ).toBe(200);
    await app.close();
  }, 60_000);

  it('every read stays under 200 ms', async () => {
    for (const path of [
      '/accounts',
      `/accounts/${bank}`,
      '/journals',
      '/journals?from=2026-06-01&to=2026-06-30',
      '/parties',
      '/vouchers',
      '/periods',
      '/summary',
      '/audit',
      `/ledger?accountId=${bank}&limit=100`,
      `/ledger/totals?accountId=${bank}&from=2026-05-10&to=2026-08-20`,
    ]) {
      const ms: number[] = [];
      for (let i = 0; i < 30; i += 1) {
        const t = performance.now();
        expect((await call(app, 'GET', path, { user })).statusCode).toBe(200);
        ms.push(performance.now() - t);
      }
      const p95 = ms.sort((a, b) => a - b)[28] ?? 0;
      if (process.env.ACCOUNTING_IT_LOG !== undefined)
        process.stdout.write(`${path} p95 ${p95.toFixed(1)} ms\n`);
      expect(p95, path).toBeLessThan(200);
    }
  }, 60_000);
});
