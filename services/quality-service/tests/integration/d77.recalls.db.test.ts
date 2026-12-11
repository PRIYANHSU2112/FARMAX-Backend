import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, customer, data, deliver, errorOf, outbox, staff } from './harness.js';

/**
 * D-77 W14.06 / W14.11 recall cases against Postgres: open quarantines at once, SoD, one approver
 * wins, notices + resend cooldown, buyer ack, close note rule, reject keeps quarantine, and the
 * Super-Admin-only release of a quarantined batch (decision 8).
 */
let app: FastifyInstance;
const TAG = randomUUID().slice(0, 6).toUpperCase();
const V = randomUUID();
const W = randomUUID();
const B1 = randomUUID();
const B2 = randomUUID();
const initiator = staff(['quality.view', 'quality.recall_initiate', 'quality.recall_approve']);
const superA = staff(['quality.view', 'quality.hold_release', 'quality.recall_initiate', 'quality.recall_approve', 'inventory.quarantine_release']);
const qa = staff(['quality.view', 'quality.hold_release', 'quality.recall_initiate']);
const buyers = [customer(), customer(), customer()];
const stranger = customer();

const line = (batchId: string, n: number) => ({
  lineNo: n,
  variant: {
    variantId: V,
    productId: randomUUID(),
    sku: `IB-${TAG}`,
    productName: 'IB H120',
    variantName: '1,000 doses',
    brandName: 'Godavari Biologicals',
    packLabel: '1 VIAL',
    imageUrl: null,
    temperatureClass: 'CC_REF',
  },
  batchId,
  batchNo: `R${String(n)}-${TAG}`,
  mfgDate: '2026-06-01',
  expiryDate: '2027-06-30',
  serialized: false,
  qty: 40,
  initialStatus: 'QC_HOLD',
});
const stateOf = (batchId: string) =>
  app.diContainer.resolve('db').qaBatchState.findUnique({ where: { batchId } });
const backdate = () =>
  app.diContainer.resolve('db').$executeRaw`
    UPDATE "quality_notices" SET "lastSentAt" = (now() AT TIME ZONE 'UTC') - interval '11 minutes'
    WHERE "userId" = ANY(${buyers}::uuid[])`;

describe.skipIf(DB_URL === undefined)('D-77 recall cases against Postgres', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await deliver(app, 'warehouse.receipt_created.v1', {
      receiptId: randomUUID(),
      cnNo: `CN-26-R${TAG}`,
      warehouseId: W,
      warehouseName: 'Mother WH',
      sourceType: 'VENDOR',
      vendorId: randomUUID(),
      vendorName: 'Godavari Biologicals',
      receivedAt: new Date().toISOString(),
      receivedBy: null,
      lines: [line(B1, 1), line(B2, 2)],
    });
    for (const [i, u] of buyers.entries())
      await deliver(app, 'warehouse.shipment_batches.v1', {
        shipmentId: randomUUID(),
        shipmentNo: `SHP-R${String(i)}-${TAG}`,
        orderId: randomUUID(),
        orderNo: `ORD-R${String(i)}-${TAG}`,
        customerUserId: u,
        warehouseId: W,
        dispatchedAt: new Date().toISOString(),
        lines: [{ variantId: V, batchId: B1, qty: 2 }],
      });
  });

  afterAll(async () => {
    await app.close();
  });

  it('open → quarantined at once; SoD; 10 approvers → 1; notices, resend cooldown, ack, close', async () => {
    const opened = await call(app, 'POST', '/quality/recalls', initiator, {
      batchId: B1,
      reason: 'Manufacturer recall notice MR-118',
    });
    expect(opened.statusCode, opened.body).toBe(201);
    const rec = data<{ id: string; status: string; version: number; recallNo: string }>(opened);
    expect(rec.status).toBe('PENDING_APPROVAL');
    expect(rec.recallNo).toMatch(/^REC-/);
    expect((await stateOf(B1))?.state).toBe('QUARANTINED');

    const again = await call(app, 'POST', '/quality/recalls', superA, { batchId: B1, reason: 'Duplicate notice' });
    expect(errorOf(again).details).toMatchObject({ reason: 'RECALL_OPEN' });
    // Manual RECALL decisions go through a case now.
    const direct = await call(app, 'POST', `/quality/batches/${B1}/decisions`, superA, {
      kind: 'RECALL',
      remarks: 'direct recall',
      expectedVersion: 0,
    }, { 'idempotency-key': `it-${randomUUID()}` });
    expect(errorOf(direct).details).toMatchObject({ reason: 'RECALL_VIA_CASE' });

    // Panel audience has no approve route; the initiator may not approve.
    expect((await call(app, 'POST', `/quality/recalls/${rec.id}/approve`, superA, { expectedVersion: rec.version })).statusCode).toBe(404);
    const self = await call(app, 'POST', `/admin/quality/recalls/${rec.id}/approve`, initiator, { expectedVersion: rec.version });
    expect(self.statusCode).toBe(403);
    expect(errorOf(self).details).toMatchObject({ reason: 'SOD_VIOLATION' });
    expect((await call(app, 'POST', `/admin/quality/recalls/${rec.id}/approve`, qa, { expectedVersion: rec.version })).statusCode).toBe(403);

    const approvers = Array.from({ length: 10 }, () =>
      staff(['quality.view', 'quality.recall_approve']),
    );
    const res = await Promise.all(
      approvers.map((u) => call(app, 'POST', `/admin/quality/recalls/${rec.id}/approve`, u, { expectedVersion: rec.version })),
    );
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(res.filter((r) => r.statusCode === 409)).toHaveLength(9);
    expect((await stateOf(B1))?.state).toBe('RECALLED');

    const events = await outbox(app, 'quality.batch_recalled.v1', 'batchId', B1);
    expect(events).toHaveLength(1);
    expect((events[0]?.buyers as unknown[]).length).toBe(3);
    const notices = data<{ items: { status: string }[] }>(await call(app, 'GET', `/quality/recalls/${rec.id}/notices`, qa));
    expect(notices.items.map((n) => n.status)).toEqual(['SENT', 'SENT', 'SENT']);

    // Cooldown: nothing due yet; after 10 minutes, parallel resends send each notice once.
    expect(data<{ resent: number }>(await call(app, 'POST', `/quality/recalls/${rec.id}/notices/resend`, qa)).resent).toBe(0);
    await backdate();
    const resends = await Promise.all(
      Array.from({ length: 5 }, () => call(app, 'POST', `/quality/recalls/${rec.id}/notices/resend`, qa)),
    );
    expect(resends.reduce((s, r) => s + data<{ resent: number }>(r).resent, 0)).toBe(3);
    const after = await outbox(app, 'quality.batch_recalled.v1', 'batchId', B1);
    expect(after.filter((e) => e.resend === 1)).toHaveLength(1);

    // Buyer ack: own notice only.
    const decisionId = data<{ recallDecisionId: string }>(await call(app, 'GET', `/quality/recalls/${rec.id}`, qa)).recallDecisionId;
    expect((await call(app, 'POST', `/certificates/recalls/${decisionId}/ack`, buyers[0] ?? '')).statusCode).toBe(200);
    expect((await call(app, 'POST', `/certificates/recalls/${decisionId}/ack`, stranger)).statusCode).toBe(404);
    const got = data<{ notices: { total: number; acknowledged: number }; completenessPct: number; version: number }>(
      await call(app, 'GET', `/admin/quality/recalls/${rec.id}`, superA),
    );
    expect(got.notices).toEqual({ total: 3, acknowledged: 1 });
    expect(got.completenessPct).toBe(33);

    const trace = data<{ warehouses: unknown; delivered: { units: number; buyers: number } }>(
      await call(app, 'GET', `/quality/recalls/${rec.id}/trace`, qa),
    );
    expect(trace.warehouses).toBe('NOT_AVAILABLE');
    expect(trace.delivered).toMatchObject({ units: 6, buyers: 3 });

    const csv = await call(app, 'GET', `/quality/recalls/${rec.id}/report.csv`, qa);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.body.trim().split('\n')).toHaveLength(4);

    const noNote = await call(app, 'POST', `/quality/recalls/${rec.id}/close`, qa, { expectedVersion: got.version });
    expect(noNote.statusCode).toBe(422);
    const closed = await call(app, 'POST', `/quality/recalls/${rec.id}/close`, qa, {
      expectedVersion: got.version,
      note: 'Two buyers reached by phone; stock collected',
    });
    expect(closed.statusCode, closed.body).toBe(200);
    expect(data<{ status: string }>(closed).status).toBe('CLOSED');
  });

  it('5 openers at once → 1 case; reject keeps quarantine; quarantine release is Super Admin + QI only', async () => {
    const opens = await Promise.all(
      Array.from({ length: 5 }, () => call(app, 'POST', '/quality/recalls', qa, { batchId: B2, reason: 'Field complaint cluster' })),
    );
    expect(opens.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(opens.filter((r) => r.statusCode === 409)).toHaveLength(4);
    const rec = data<{ id: string; version: number }>(opens.find((r) => r.statusCode === 201) ?? opens[0]!);

    const rej = await call(app, 'POST', `/admin/quality/recalls/${rec.id}/reject`, superA, {
      expectedVersion: rec.version,
      reason: 'Complaints traced to storage at the farm',
    });
    expect(rej.statusCode, rej.body).toBe(200);
    expect((await stateOf(B2))?.state).toBe('QUARANTINED');

    const st = await stateOf(B2);
    const release = (who: string, extra: Record<string, unknown> = {}) =>
      call(app, 'POST', `/quality/batches/${B2}/decisions`, who, {
        kind: 'RELEASE',
        remarks: 'Investigation cleared the batch',
        expectedVersion: st?.version ?? 0,
        ...extra,
      }, { 'idempotency-key': `it-${randomUUID()}` });
    expect((await release(qa)).statusCode).toBe(403);
    const noQi = await release(superA);
    expect(noQi.statusCode).toBe(422);
    expect(errorOf(noQi).details).toMatchObject({ reason: 'INVESTIGATION_REQUIRED' });
  });
});
