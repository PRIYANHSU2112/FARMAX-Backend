import { createHmac } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, INTERNAL_TOKEN, buildTestApp, call, data, errorOf, randomCode, staff } from './harness.js';

/** D-78 C52 firm documents + D11 encrypted warehouse bank account. */
let app: FastifyInstance;
const BASE = ['warehouse.view', 'warehouse.create', 'warehouse.configure'];
const admin = staff([...BASE, 'warehouse.bank_manage']);
const plain = staff(BASE);
const ACCOUNT = '001234564321';
const db = () => app.diContainer.resolve('db');

const receipt = (uploaderId: string, name = 'gst.pdf') => {
  const body = Buffer.from(
    JSON.stringify({
      purpose: 'wms_document',
      key: `test/wms/${randomCode('wd')}.pdf`,
      uploaderId,
      kind: 'document',
      mime: 'application/pdf',
      size: 2048,
      fileName: name,
      scanStatus: 'CLEAN',
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
  ).toString('base64url');
  return `${body}.${createHmac('sha256', INTERNAL_TOKEN).update(body).digest('base64url')}`;
};

const draft = (extra: Record<string, unknown> = {}) => ({
  code: randomCode('d78'),
  name: 'IT D-78 Depot',
  type: 'DEPOT',
  addressLine: 'Plot 78, Industrial Estate',
  city: 'Eluru',
  district: 'Eluru',
  stateCode: '37',
  pinCode: '534001',
  temperatureClasses: ['AMB'],
  ...extra,
});

interface Wh {
  id: string;
  version: number;
  documents: { docType: string; fileName: string | null; uploadedAt: string }[];
  bankAccount: { holderName: string; ifsc: string; last4: string; proofUploaded: boolean; version: number } | null;
}

describe.skipIf(DB_URL === undefined)('D-78 warehouse documents + bank account against Postgres', () => {
  let W = '';

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });

  it('create stores documents + an encrypted bank account; detail shows them masked', async () => {
    const res = await call(app, 'POST', '/admin/warehouses', admin, draft({
      documents: [
        { docType: 'GST_CERTIFICATE', receipt: receipt(admin) },
        { docType: 'AGREEMENT', receipt: receipt(admin, 'lease.pdf') },
      ],
      bankAccount: { holderName: 'Satya Agro', accountNumber: ACCOUNT, ifsc: 'sbin0001234', proofReceipt: receipt(admin, 'cheque.pdf') },
    }));
    expect(res.statusCode).toBe(201);
    expect(res.body).not.toContain(ACCOUNT);
    const w = data<Wh>(res);
    W = w.id;
    expect(w.documents.map((d) => d.docType)).toEqual(['AGREEMENT', 'GST_CERTIFICATE']);
    expect(w.bankAccount).toMatchObject({ holderName: 'Satya Agro', ifsc: 'SBIN0001234', last4: '4321', proofUploaded: true, version: 1 });
    const row = await db().wmsBankAccount.findUniqueOrThrow({ where: { warehouseId: W } });
    expect(Buffer.from(row.accountCipher).toString('latin1')).not.toContain(ACCOUNT);
    expect(row.accountKid).toBe('it');
    // Audit keeps masked values only.
    const audit = await db().wmsAuditLog.findFirstOrThrow({ where: { targetId: W, action: 'warehouse.bank_account_set' } });
    expect(JSON.stringify(audit)).not.toContain(ACCOUNT);
  });

  it('PATCH documents replaces that type only, without a version bump', async () => {
    const before = data<Wh>(await call(app, 'GET', `/admin/warehouses/${W}`, plain));
    const res = await call(app, 'PATCH', `/admin/warehouses/${W}`, plain, {
      expectedVersion: before.version,
      documents: [{ docType: 'GST_CERTIFICATE', receipt: receipt(plain, 'gst-v2.pdf') }],
    });
    expect(res.statusCode).toBe(200);
    const after = data<Wh>(res);
    expect(after.version).toBe(before.version);
    expect(after.documents).toHaveLength(2);
    expect(after.documents.find((d) => d.docType === 'GST_CERTIFICATE')?.fileName).toBe('gst-v2.pdf');
    expect(after.documents.find((d) => d.docType === 'AGREEMENT')?.fileName).toBe('lease.pdf');
    // A receipt uploaded by someone else is refused.
    const stolen = await call(app, 'PATCH', `/admin/warehouses/${W}`, plain, {
      expectedVersion: before.version,
      documents: [{ docType: 'ADDRESS_PROOF', receipt: receipt(admin) }],
    });
    expect(stolen.statusCode).toBe(422);
  });

  it('bank_manage is required for bank fields and the full read', async () => {
    const bank = { holderName: 'X Y', accountNumber: '123456789', ifsc: 'HDFC0000001' };
    expect((await call(app, 'POST', '/admin/warehouses', plain, draft({ bankAccount: bank }))).statusCode).toBe(403);
    expect((await call(app, 'GET', `/admin/warehouses/${W}/bank-account`, plain)).statusCode).toBe(403);
    expect(
      (await call(app, 'PUT', `/admin/warehouses/${W}/bank-account`, plain, { ...bank, expectedVersion: 1, reason: 'Change bank' })).statusCode,
    ).toBe(403);
    const bad = await call(app, 'PUT', `/admin/warehouses/${W}/bank-account`, admin, { ...bank, ifsc: 'HDFC1000001', expectedVersion: 1, reason: 'Change bank' });
    expect(bad.statusCode).toBe(422);
  });

  it('full read decrypts and is audited; PUT is versioned and race-free', async () => {
    const res = await call(app, 'GET', `/admin/warehouses/${W}/bank-account`, admin);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(data<{ accountNumber: string }>(res).accountNumber).toBe(ACCOUNT);
    expect(await db().wmsAuditLog.count({ where: { targetId: W, action: 'warehouse.bank_account_viewed' } })).toBe(1);

    const body = { holderName: 'Satya Agro Pvt', accountNumber: '998877665544', ifsc: 'HDFC0000001', reason: 'Bank changed per agreement' };
    const stale = await call(app, 'PUT', `/admin/warehouses/${W}/bank-account`, admin, { ...body, expectedVersion: 0 });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale).details?.reason).toBe('VERSION_CONFLICT');

    const [a, b] = await Promise.all([
      call(app, 'PUT', `/admin/warehouses/${W}/bank-account`, admin, { ...body, expectedVersion: 1 }),
      call(app, 'PUT', `/admin/warehouses/${W}/bank-account`, admin, { ...body, accountNumber: '111122223333', expectedVersion: 1 }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const won = data<{ last4: string; version: number; proofUploaded: boolean }>(a.statusCode === 200 ? a : b);
    expect(won).toMatchObject({ version: 2, proofUploaded: true });
    const full = data<{ accountNumber: string }>(await call(app, 'GET', `/admin/warehouses/${W}/bank-account`, admin));
    expect(full.accountNumber.slice(-4)).toBe(won.last4);
  });
});
