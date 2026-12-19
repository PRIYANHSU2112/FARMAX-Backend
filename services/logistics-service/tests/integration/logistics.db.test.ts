import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DB_URL,
  buildTestApp,
  call,
  data,
  deliver,
  driverLogin,
  driverSnapshot,
  outbox,
  reasonOf,
  removed,
  staff,
} from './harness.js';

const ELIGIBILITY = 'logistics.eligibility_changed.v1';
/** A well-formed media receipt (`body.sig`); the media stub turns it into a key. */
const rcpt = () => `r${randomUUID().replaceAll('-', '')}.sig`;

describe.skipIf(DB_URL === undefined)('logistics-service against Postgres (D-67 Phase 1)', () => {
  let app: FastifyInstance;
  const W1 = randomUUID();
  let reviewer: string;
  let reviewer2: string;
  let w1Staff: string;

  beforeAll(async () => {
    app = await buildTestApp();
    reviewer = staff([
      'drivers.view',
      'drivers.documents_review',
      'logistics.fleet_manage',
      'logistics.settings_manage',
    ]);
    reviewer2 = staff(['drivers.view', 'drivers.documents_review']);
    w1Staff = staff([], {
      [W1]: [
        'drivers.view',
        'drivers.documents_review',
        'logistics.fleet_manage',
        'warehouse.view',
      ],
    });
  });
  afterAll(() => app.close());

  /** A linked, ACTIVE app driver at W1. */
  const newDriver = async () => {
    const userId = driverLogin();
    const s = driverSnapshot({ userId, warehouseId: W1 });
    await deliver(app, 'dispatch.driver_changed.v1', s);
    return { userId, driverId: s.driverId };
  };

  /** Driver uploads, a different reviewer approves. */
  const verified = async (token: string, body: Record<string, unknown>) => {
    const sub = await call(app, 'POST', '/driver-app/documents', token, {
      receipt: rcpt(),
      ...body,
    });
    expect(sub.statusCode, sub.body).toBe(201);
    const id = data<{ id: string }>(sub).id;
    const ok = await call(app, 'POST', `/admin/logistics/documents/${id}/approve`, reviewer, {
      expectedVersion: 0,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    return id;
  };

  it('projection: a new app driver gets a profile and its first eligibility event; stale snapshots are ignored', async () => {
    const userId = driverLogin();
    const s = driverSnapshot({ userId, warehouseId: W1, version: 3 });
    const eventId = randomUUID();
    await deliver(app, 'dispatch.driver_changed.v1', s, eventId);
    await deliver(app, 'dispatch.driver_changed.v1', s, eventId); // redelivery: inbox no-op
    await deliver(app, 'dispatch.driver_changed.v1', { ...s, warehouseId: null, version: 2 }); // stale

    const me = await call(app, 'GET', '/driver-app/me', userId);
    expect(me.statusCode, me.body).toBe(200);
    expect(data(me)).toMatchObject({ driverId: s.driverId, eligibility: { eligible: false } });
    const events = await outbox(app, ELIGIBILITY, 'subjectId', s.driverId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      subjectType: 'DRIVER',
      eligible: false,
      reasons: ['DRIVING_LICENCE_MISSING', 'AADHAAR_MISSING', 'COLD_CHAIN_TRAINING_MISSING'],
      version: 1,
    });
    const detail = await call(app, 'GET', `/logistics/drivers/${s.driverId}`, w1Staff);
    expect(data(detail)).toMatchObject({ warehouse: null, app: true });
  });

  it('documents → eligibility: licence + masked Aadhaar make the driver eligible (warehouse is told)', async () => {
    const { userId, driverId } = await newDriver();
    await verified(userId, {
      docType: 'DRIVING_LICENCE',
      number: 'AP39 2019 0004521',
      validUntil: '2031-05-14',
    });
    await verified(userId, { docType: 'AADHAAR', aadhaarLast4: '4521' });
    const me = data<{
      aadhaarLast4: string;
      eligibility: { eligible: boolean; reasons: string[] };
    }>(await call(app, 'GET', '/driver-app/me', userId));
    expect(me.aadhaarLast4).toBe('4521');
    expect(me.eligibility).toMatchObject({
      eligible: true,
      reasons: ['COLD_CHAIN_TRAINING_MISSING'],
    });
    const last = (await outbox(app, ELIGIBILITY, 'subjectId', driverId))[0];
    // v1 = all missing, v2 = licence in (reasons changed), v3 = Aadhaar in → eligible.
    expect(last).toMatchObject({ eligible: true, coldEligible: false, version: 3 });

    const mine = data<{ driver: { items: { docType: string; status: string }[] } }>(
      await call(app, 'GET', '/driver-app/documents', userId),
    );
    expect(mine.driver.items.map((i) => [i.docType, i.status])).toEqual([
      ['DRIVING_LICENCE', 'VERIFIED'],
      ['COLD_CHAIN_TRAINING', 'MISSING'],
      ['AADHAAR', 'VERIFIED'],
      ['PAN', 'MISSING'],
    ]);
  });

  it('a replacement keeps the old VERIFIED document valid until it is approved', async () => {
    const { userId, driverId } = await newDriver();
    const first = await verified(userId, {
      docType: 'DRIVING_LICENCE',
      number: 'AP3920190004521',
      validUntil: '2027-01-01',
    });
    await call(app, 'POST', '/driver-app/documents', userId, {
      docType: 'DRIVING_LICENCE',
      number: 'AP3920190004521',
      validUntil: '2037-01-01',
      receipt: rcpt(),
    });
    const list = data<{ id: string; status: string }[]>(
      await call(app, 'GET', `/logistics/documents?ownerId=${driverId}`, w1Staff),
    );
    expect(list.find((d) => d.id === first)?.status).toBe('VERIFIED');
    expect(list.filter((d) => d.status === 'UNDER_REVIEW')).toHaveLength(1);
  });

  it('four-eyes, scope and PAN: staff uploads need another reviewer; one live driver per PAN', async () => {
    const a = await newDriver();
    const b = await newDriver();
    const up = await call(app, 'POST', '/logistics/documents', w1Staff, {
      ownerId: a.driverId,
      docType: 'PAN',
      number: 'aklpk7741q',
      receipt: rcpt(),
    });
    expect(up.statusCode, up.body).toBe(201);
    const id = data<{ id: string; numberMasked: string }>(up).id;
    expect(data<{ numberMasked: string }>(up).numberMasked).toBe('XXXXXX741Q');
    const self = await call(app, 'POST', `/logistics/documents/${id}/approve`, w1Staff, {
      expectedVersion: 0,
    });
    expect(self.statusCode).toBe(403);
    expect(reasonOf(self)).toBe('SAME_PERSON');
    const full = data<{ number: string }>(
      await call(app, 'GET', `/admin/logistics/documents/${id}`, reviewer2),
    );
    expect(full.number).toBe('AKLPK7741Q');
    expect(
      (
        await call(app, 'POST', `/admin/logistics/documents/${id}/approve`, reviewer2, {
          expectedVersion: 0,
        })
      ).statusCode,
    ).toBe(200);

    const dup = await call(app, 'POST', '/driver-app/documents', b.userId, {
      docType: 'PAN',
      number: 'AKLPK7741Q',
      receipt: rcpt(),
    });
    expect(dup.statusCode).toBe(409);
    expect(reasonOf(dup)).toBe('PAN_IN_USE');
  });

  it('race: 10 concurrent approvals of one document → exactly one wins', async () => {
    const { userId } = await newDriver();
    const sub = await call(app, 'POST', '/driver-app/documents', userId, {
      docType: 'DRIVING_LICENCE',
      number: 'AP3920190009999',
      validUntil: '2031-01-01',
      receipt: rcpt(),
    });
    const id = data<{ id: string }>(sub).id;
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `/admin/logistics/documents/${id}/approve`, reviewer, {
          expectedVersion: 0,
        }),
      ),
    );
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(results.filter((r) => r.statusCode === 409)).toHaveLength(9);
  });

  it('race: 10 concurrent submissions of one document leave exactly one under review', async () => {
    const { userId, driverId } = await newDriver();
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', '/driver-app/documents', userId, {
          docType: 'AADHAAR',
          aadhaarLast4: '1234',
          receipt: rcpt(),
        }),
      ),
    );
    expect(results.every((r) => r.statusCode === 201 || r.statusCode === 409)).toBe(true);
    const pending = data<unknown[]>(
      await call(
        app,
        'GET',
        `/admin/logistics/documents?ownerId=${driverId}&status=UNDER_REVIEW`,
        reviewer,
      ),
    );
    expect(pending).toHaveLength(1);
  });

  it('race: an approval and a concurrent expiry recompute end with the right eligibility', async () => {
    const { userId, driverId } = await newDriver();
    await verified(userId, { docType: 'AADHAAR', aadhaarLast4: '1111' });
    const sub = await call(app, 'POST', '/driver-app/documents', userId, {
      docType: 'DRIVING_LICENCE',
      number: 'AP3920190001111',
      validUntil: '2031-01-01',
      receipt: rcpt(),
    });
    const id = data<{ id: string }>(sub).id;
    const docs = app.diContainer.resolve('documentsService');
    const run = app.diContainer.resolve('runInTransaction');
    await Promise.all([
      call(app, 'POST', `/admin/logistics/documents/${id}/approve`, reviewer, {
        expectedVersion: 0,
      }),
      ...Array.from({ length: 5 }, () => run((tx) => docs.recompute(tx, 'DRIVER', driverId, 'it'))),
    ]);
    const me = data<{ eligibility: { eligible: boolean } }>(
      await call(app, 'GET', '/driver-app/me', userId),
    );
    expect(me.eligibility.eligible).toBe(true);
  });

  it('expiry job: past valid-until → EXPIRED, the driver loses eligibility, notices go once', async () => {
    const { userId, driverId } = await newDriver();
    const dl = await verified(userId, {
      docType: 'DRIVING_LICENCE',
      number: 'AP3920190002222',
      validUntil: '2031-01-01',
    });
    await verified(userId, { docType: 'AADHAAR', aadhaarLast4: '2222' });
    const db = app.diContainer.resolve('db');
    await db.lgxDocument.update({
      where: { id: dl },
      data: { validUntil: new Date('2020-01-01T00:00:00.000Z') },
    });
    const job = app.diContainer.resolve('documentsService');
    expect((await job.expireDue()).expired).toBeGreaterThanOrEqual(1);
    const me = data<{ eligibility: { eligible: boolean; reasons: string[] } }>(
      await call(app, 'GET', '/driver-app/me', userId),
    );
    expect(me.eligibility).toMatchObject({ eligible: false });
    expect(me.eligibility.reasons).toContain('DRIVING_LICENCE_EXPIRED');
    expect(await outbox(app, 'logistics.document_status_changed.v1', 'documentId', dl)).toEqual(
      expect.arrayContaining([expect.objectContaining({ change: 'EXPIRED', ownerId: driverId })]),
    );

    const soon = await verified(userId, {
      docType: 'COLD_CHAIN_TRAINING',
      validUntil: new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10),
    });
    await job.expireDue();
    await job.expireDue();
    const notices = (
      await outbox(app, 'logistics.document_status_changed.v1', 'documentId', soon)
    ).filter((e) => e.change === 'DUE_SOON');
    expect(notices).toHaveLength(1);
  });

  it('user.deleted.v1: profile anonymised, documents and files deleted, never eligible again', async () => {
    const { userId, driverId } = await newDriver();
    await verified(userId, {
      docType: 'DRIVING_LICENCE',
      number: 'AP3920190003333',
      validUntil: '2031-01-01',
    });
    const filesBefore = removed.length;
    await deliver(app, 'user.deleted.v1', { userId, deletedByUserId: null });
    expect(removed.length).toBe(filesBefore + 1);
    const db = app.diContainer.resolve('db');
    expect(await db.lgxDocument.count({ where: { ownerId: driverId } })).toBe(0);
    const p = await db.lgxDriverProfile.findUnique({ where: { driverId } });
    expect(p).toMatchObject({ aadhaarLast4: null, panHash: null, eligible: false });
    expect(p?.deletedAt).not.toBeNull();
    expect(p?.eligibilityReasons[0]).toBe('ACCOUNT_DELETED');
    expect((await call(app, 'GET', '/driver-app/me', userId)).statusCode).toBe(403);
  });

  it('unique keys: no unexpected nullable column in a unique index (D-67 R2)', async () => {
    const db = app.diContainer.resolve('db');
    const rows = await db.$queryRaw<{ index: string; column: string; partial: boolean }[]>`
      SELECT i.relname AS "index", a.attname AS "column", ix.indpred IS NOT NULL AS "partial"
        FROM pg_index ix
        JOIN pg_class i ON i.oid = ix.indexrelid
        JOIN pg_class t ON t.oid = ix.indrelid
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey)
       WHERE ix.indisunique AND NOT a.attnotnull AND NOT ix.indnullsnotdistinct
         AND (t.relname LIKE 'logistics\\_%' OR t.relname = 'warehouse_dispatch_drivers')`;
    // Intended multi-NULL uniques: drivers without an app login; PAN only once set; bank accounts
    // of manual payouts have no RazorpayX fund account; a D-80 rate publish gets its version only
    // when approved. NULLS NOT DISTINCT keys (D-80 "all warehouses" rows) treat NULL as a value.
    expect(rows.map((r) => r.index).sort()).toEqual([
      'logistics_bank_accounts_fundAccountId_key',
      'logistics_delivery_rate_publishes_version_key',
      'logistics_driver_profiles_live_pan_key',
      'logistics_driver_profiles_userId_key',
      'warehouse_dispatch_drivers_appUserId_key',
    ]);
  });
});
