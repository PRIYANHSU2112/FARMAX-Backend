import { randomUUID } from 'node:crypto';

import { asValue } from 'awilix';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { confirmedOrder, gstin, issue, startInvoiceApp, taxed } from './invoices.fixtures.js';
import { DB_URL, app, call, staff } from './orders.harness.js';

/** D-77 W20.02: e-invoice rows for B2B documents, provider off / mock, races, cancel and retry. */
describe.skipIf(DB_URL === undefined)('e-invoices (D-77 W20.02)', () => {
  const manager = staff('invoices.view', 'invoices.manage');
  const post = (id: string, action: string, payload: object) =>
    call('POST', `/admin/invoices/einvoices/${id}/${action}`, { user: manager, idem: randomUUID(), payload });
  const get = async (id: string) =>
    (JSON.parse((await call('GET', `/admin/invoices/einvoices/${id}`, { user: manager })).body) as {
      data: { status: string; version: number; irn: string | null; connector: string; attempts: number };
    }).data;

  beforeAll(async () => {
    await startInvoiceApp({ EINVOICE_PROVIDER: 'mock' });
  });
  afterAll(async () => {
    await app.close();
  });

  const b2bDoc = async () => {
    const order = await confirmedOrder([{ variantId: taxed, qty: 1 }], '37', gstin('37', 'AAACZ1234B'));
    return issue(order.id, [{ lineNo: 1, qty: 1 }]);
  };

  it('B2B document gets a DRAFT e-invoice; B2C none; provider off → 409 PROVIDER_OFF', async () => {
    const doc = await b2bDoc();
    const e = await get(doc.id);
    expect(e).toMatchObject({ status: 'DRAFT', irn: null, connector: 'MOCK', attempts: 0 });

    const b2c = await confirmedOrder([{ variantId: taxed, qty: 1 }]);
    const plain = await issue(b2c.id, [{ lineNo: 1, qty: 1 }]);
    expect((await call('GET', `/admin/invoices/einvoices/${plain.id}`, { user: manager })).statusCode).toBe(404);

    const config = app.diContainer.resolve('config');
    app.diContainer.register('config', asValue({ ...config, EINVOICE_PROVIDER: 'off' }));
    try {
      const off = await post(doc.id, 'submit', { expectedVersion: e.version });
      expect(off.statusCode).toBe(409);
      expect(off.body).toContain('PROVIDER_OFF');
      expect((await get(doc.id)).connector).toBe('NOT_AVAILABLE');
    } finally {
      app.diContainer.register('config', asValue(config));
    }
  });

  it('submit ×10 → one IRN; stale version 409; cancel within 24 h; retry only from FAILED', async () => {
    const doc = await b2bDoc();
    const { version } = await get(doc.id);
    const codes = (await Promise.all(Array.from({ length: 10 }, () => post(doc.id, 'submit', { expectedVersion: version })))).map(
      (r) => r.statusCode,
    );
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(9);

    const done = await get(doc.id);
    expect(done).toMatchObject({ status: 'GENERATED', attempts: 1 });
    expect(done.irn).toMatch(/^[0-9a-f]{64}$/);
    const tax = await app.diContainer.resolve('db').taxDocument.findUniqueOrThrow({ where: { id: doc.id } });
    expect(tax.irn).toBe(done.irn);

    expect((await post(doc.id, 'retry', { expectedVersion: done.version })).body).toContain('INVALID_STATE');
    expect((await post(doc.id, 'cancel', { expectedVersion: version, reason: 'Wrong buyer GSTIN' })).body).toContain(
      'VERSION_CONFLICT',
    );
    const cancelled = await post(doc.id, 'cancel', { expectedVersion: done.version, reason: 'Wrong buyer GSTIN' });
    expect(cancelled.statusCode).toBe(200);
    expect((await get(doc.id)).status).toBe('CANCELLED');

    // A failed attempt (provider error) is retried; the old attempt's late answer cannot win.
    const failed = await b2bDoc();
    await app.diContainer.resolve('db').eInvoice.update({
      where: { taxDocumentId: failed.id },
      data: { status: 'FAILED', attempts: 1, lastError: 'IRP timeout' },
    });
    const f = await get(failed.id);
    expect((await post(failed.id, 'submit', { expectedVersion: f.version })).body).toContain('INVALID_STATE');
    const retried = await post(failed.id, 'retry', { expectedVersion: f.version });
    expect(retried.statusCode).toBe(200);
    expect(await get(failed.id)).toMatchObject({ status: 'GENERATED', attempts: 2 });

    const kpis = (JSON.parse((await call('GET', '/admin/invoices/einvoices/kpis', { user: manager })).body) as {
      data: { generated: number; cancelled: number; connector: string };
    }).data;
    expect(kpis.generated).toBeGreaterThanOrEqual(1);
    expect(kpis.cancelled).toBeGreaterThanOrEqual(1);
    expect(kpis.connector).toBe('MOCK');
  });
});
