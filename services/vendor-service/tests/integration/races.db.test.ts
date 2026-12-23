import { randomUUID } from 'node:crypto';

import type { EventEnvelope } from '@farmx/infra/events';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { istAt, istDay } from '../../src/adapters/clock.js';
import type { TitleFacts } from '../../src/adapters/warehouse-client.js';
import type { VendorCaller } from '../../src/middleware/guards.js';
import { DB_URL, FakeWarehouse, buildTestApp, call, data, staff } from './harness.js';

/**
 * D-79 P11: a mismatched tax invoice and the next payout run of the same vendor at once (P2 rule:
 * held runs vs the next run). Whatever wins, no sale of the invoice period is left in a run that is
 * not on hold. Same DB rule as harness.ts.
 */
interface Row {
  id: string;
  version: number;
}

describe.skipIf(DB_URL === undefined)('invoice hold vs payout run (D-79 P11)', () => {
  let app: FastifyInstance;
  const wh = new FakeWarehouse();
  const maker = staff('settlements.view', 'settlements.manage', 'settlements.approve');
  const checker = staff('settlements.view', 'settlements.manage', 'settlements.approve');
  const S = '/admin/settlements';
  const today = istDay();
  const yesterday = istDay(new Date(Date.now() - 86_400_000));

  beforeAll(async () => {
    app = await buildTestApp({
      warehouseClient: wh,
      mediaFiles: {
        verify: () => ({
          key: `vendor/it/${randomUUID()}.pdf`,
          mime: 'application/pdf',
          size: 1000,
          fileName: 'invoice.pdf',
          sha256: 'a'.repeat(64),
        }),
      },
    });
  });
  afterAll(() => app.close());

  const cradle = () => app.diContainer.cradle;

  const term = async (vendorId: string) => {
    const c = await call(app, 'POST', `${S}/terms`, {
      user: maker,
      payload: { vendorId, scopeKey: 'ALL', basis: 'RATE', ratePaise: 8000 },
    });
    const s = await call(app, 'POST', `${S}/terms/${data<Row>(c).id}/submit`, {
      user: maker,
      payload: { expectedVersion: data<Row>(c).version },
    });
    const a = await call(app, 'POST', `${S}/terms/${data<Row>(s).id}/approve`, {
      user: checker,
      payload: { expectedVersion: data<Row>(s).version },
    });
    expect(a.statusCode, a.body).toBe(200);
  };

  const deliver = async (t: TitleFacts) => {
    const type = 'warehouse.title_transferred.v1';
    const handler = cradle().settlementPayables.eventHandlers()[type];
    const env = {
      id: randomUUID(),
      type,
      version: 1,
      occurredAt: new Date().toISOString(),
      source: 'warehouse-service',
      correlationId: t.id,
      data: { titleEventId: t.id, kind: t.kind, vendorId: t.vendorId },
    } as EventEnvelope;
    await cradle().runInTransaction((tx) => handler?.(env, tx) ?? Promise.resolve());
    await cradle().settlementPayables.priceByTitle(t.id);
  };

  /** Three sales today, accrued by yesterday's cut-off so a run of yesterday takes them. */
  const vendorWithSales = async () => {
    const v = wh.newVendor();
    await term(v);
    for (let i = 0; i < 3; i++) await deliver(wh.title(v));
    await cradle().db.vndPayable.updateMany({
      where: { vendorId: v, status: 'ACCRUED', dueAt: { not: null } },
      data: { accruedAt: istAt(yesterday, '12:00'), dueAt: istAt(yesterday, '12:00') },
    });
    return v;
  };

  it('upload ×1 + generate ×1 at once, 4 vendors: every sale of the period is held (payable or its run)', async () => {
    const vendors = await Promise.all(Array.from({ length: 4 }, vendorWithSales));
    await Promise.all(
      vendors.map(async (v, i) => {
        const vc: VendorCaller = {
          userId: randomUUID(),
          vendorId: v,
          ip: '127.0.0.1',
          requestId: 'it',
          has: () => true,
        };
        const [inv, gen] = await Promise.all([
          cradle().settlementInvoices.upload(vc, {
            number: `INV-IT-${String(i)}-${v.slice(0, 6)}`,
            invoiceDate: today,
            from: today,
            to: today,
            units: 1,
            amountPaise: 100,
            receipt: 'r',
          }),
          call(app, 'POST', `${S}/runs/generate`, {
            user: maker,
            payload: { day: yesterday, vendorId: v },
          }),
        ]);
        expect(inv?.status).toBe('MISMATCH');
        expect(gen.statusCode, gen.body).toBe(200);
      }),
    );
    const db = cradle().db;
    for (const v of vendors) {
      const payables = await db.vndPayable.findMany({
        where: { vendorId: v },
        select: { status: true, runId: true },
      });
      expect(payables).toHaveLength(3);
      const runIds = [...new Set(payables.flatMap((p) => (p.runId === null ? [] : [p.runId])))];
      const runs = await db.vndRun.findMany({
        where: { id: { in: runIds } },
        select: { status: true },
      });
      expect(
        runs.every((r) => r.status === 'ON_HOLD'),
        v,
      ).toBe(true);
      expect(
        payables.every(
          (p) => p.status === 'ON_HOLD' || (p.status === 'IN_RUN' && p.runId !== null),
        ),
        v,
      ).toBe(true);
    }
  }, 120_000);
});
