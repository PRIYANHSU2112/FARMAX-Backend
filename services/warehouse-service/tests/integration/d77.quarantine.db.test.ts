import { createHmac, randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, INTERNAL_TOKEN, buildTestApp, call, data, errorOf, inventoryCutover, outbox, productFacts, randomCode, staff } from './harness.js';

/** D-77 W14: hold → investigation → release / disposal (QA → Finance → certificate) / RTV, races and SoD. */
let app: FastifyInstance;
const BASE = [
  'warehouse.view',
  'warehouse.configure',
  'warehouse.create',
  'inventory.view',
  'inventory.receive',
  'quality.view',
  'quality.hold_create',
  'quality.hold_release',
  'vendors.manage',
  'receiving.debit_note_manage',
];
const maker = staff(BASE);
const qa = staff(['quality.view', 'quality.hold_create', 'quality.deviation_close']);
const finance = staff(['quality.view', 'inventory.write_off', 'receiving.debit_note_approve']);
const superAdmin = staff([...BASE, 'inventory.quarantine_release', 'quality.deviation_close', 'inventory.write_off', 'receiving.debit_note_approve']);
const A = randomUUID();
const TAG = randomUUID().slice(0, 4).toUpperCase();
let W = '';
let bins: string[] = [];
let vendorId = '';
const batch: Record<string, string> = {};

const db = () => app.diContainer.resolve('db');
const summary = () => db().wmsStockSummary.findUniqueOrThrow({ where: { warehouseId_variantId: { warehouseId: W, variantId: A } } });
const receipt = (uploaderId: string) => {
  const body = Buffer.from(
    JSON.stringify({
      purpose: 'wms_document',
      key: `test/wms/${randomCode('cert')}.pdf`,
      uploaderId,
      kind: 'document',
      mime: 'application/pdf',
      size: 4096,
      fileName: 'destruction.pdf',
      scanStatus: 'CLEAN',
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
  ).toString('base64url');
  return `${body}.${createHmac('sha256', INTERNAL_TOKEN).update(body).digest('base64url')}`;
};

interface Hold {
  id: string;
  holdNo: string;
  status: string;
  version: number;
  investigationId: string | null;
  dispositionId: string | null;
  outcome: string | null;
}
interface Inv {
  id: string;
  status: string;
  version: number;
}
interface Doc {
  id: string;
  status: string;
  version: number;
  debitNoteId?: string | null;
  challanNo?: string | null;
  vendorBornePaise?: number;
  lines: { borneBy?: string; ownerType?: string }[];
}
const hold = async (id: string) => data<Hold>(await call(app, 'GET', `/wms/quarantine/holds/${id}`, maker));

/** Hold → investigation (maker) → submit → QA decision → DISPOSITION_PENDING. */
const decided = async (batchId: string, qty: number, decision: 'RELEASE' | 'RTV' | 'DISPOSAL') => {
  const h = data<Hold>(
    await call(app, 'POST', '/wms/quarantine/holds', maker, {
      warehouseId: W,
      batchId,
      qty,
      reasonCode: 'DAMAGE',
      notes: 'Torn bags found at cycle count',
    }),
  );
  const started = await call(app, 'POST', `/wms/quarantine/holds/${h.id}/investigation`, maker);
  expect(started.statusCode, started.body).toBe(201);
  let i = data<Inv>(started);
  i = data<Inv>(
    await call(app, 'PATCH', `/wms/quarantine/investigations/${i.id}`, maker, {
      expectedVersion: i.version,
      findings: 'Bags torn by forklift; contents exposed to moisture',
      rootCause: 'HANDLING',
    }),
  );
  i = data<Inv>(await call(app, 'POST', `/wms/quarantine/investigations/${i.id}/submit`, maker, { expectedVersion: i.version }));
  const done = await call(app, 'POST', `/wms/quarantine/investigations/${i.id}/decide`, qa, {
    expectedVersion: i.version,
    decision,
    note: 'Decided after physical inspection',
  });
  expect(done.statusCode, done.body).toBe(200);
  return hold(h.id);
};

describe.skipIf(DB_URL === undefined)('D-77 W14 quarantine (Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    await db().wmsSetting.upsert({
      where: { key_scope: { key: 'stock.writesMode', scope: 'GLOBAL' } },
      create: { key: 'stock.writesMode', scope: 'GLOBAL', value: 'WMS' },
      update: { value: 'WMS' },
    });
    inventoryCutover.mode = 'WMS';
    productFacts.set(A, {
      variantId: A,
      productId: randomUUID(),
      sku: `QH-${A.slice(0, 4)}`,
      barcode: null,
      productName: 'Layer Mash 25 kg',
      variantName: 'Layer Mash 25 kg',
      manufacturerName: null,
      packSize: '25.000',
      packUnit: 'KG',
      isPrescriptionRequired: false,
      temperatureClass: 'AMB',
      shelfLifeMonths: 12,
      isActive: true,
      categoryId: randomUUID(),
      categoryPath: [randomUUID()],
      brandId: randomUUID(),
      brandName: 'NutriFarm',
      hsnCode: '2309',
      gstRate: '5.00',
      weightGrams: 25_000,
      minOrderQty: 1,
      maxOrderQty: null,
      version: 1,
    });
    W = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', superAdmin, {
        code: randomCode('qh'),
        name: 'IT D77 Quarantine',
        type: 'DEPOT',
        addressLine: 'Plot 4, Industrial Estate',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: '534003',
        temperatureClasses: ['AMB'],
      }),
    ).id;
    const zone = data<{ id: string }>(
      await call(app, 'POST', `/admin/warehouses/${W}/zones`, superAdmin, { code: 'A', name: 'Feed', temperatureClass: 'AMB' }),
    );
    await call(app, 'POST', `/admin/warehouses/${W}/zones/${zone.id}/racks`, superAdmin, {
      maxWeightKg: 9000,
      volumeM3: 30,
      generateBins: { count: 2, maxWeightKg: 3000, volumeM3: 10 },
    });
    bins = data<{ id: string }[]>(await call(app, 'GET', `/admin/warehouses/${W}/bins?limit=10`, superAdmin)).map((b) => b.id);
    vendorId = data<{ id: string }>(
      await call(app, 'POST', '/admin/wms/vendors', superAdmin, { code: randomCode('V').slice(0, 20), name: 'Layer Feeds Co', defaultOwnership: 'SOR' }),
    ).id;
    const r = await call(
      app,
      'POST',
      '/admin/wms/stock/receipts',
      superAdmin,
      {
        warehouseId: W,
        vendorId,
        lines: [
          { variantId: A, batchNo: `R1-${TAG}`, expiryDate: '2027-09-01', qty: 30, binId: bins[0], ownerType: 'FARMX', vendorId },
          { variantId: A, batchNo: `D1-${TAG}`, expiryDate: '2027-08-01', qty: 20, binId: bins[1], ownerType: 'SOR', vendorId },
          { variantId: A, batchNo: `E1-${TAG}`, expiryDate: '2027-07-01', qty: 12, binId: bins[0], ownerType: 'SOR', vendorId },
        ],
      },
      { 'idempotency-key': randomUUID() },
    );
    expect(r.statusCode, r.body).toBe(201);
    for (const l of data<{ lines: { batchId: string; batchNo: string }[] }>(r).lines) {
      batch[l.batchNo.slice(0, 2)] = l.batchId;
      const rel = await call(app, 'POST', '/wms/stock/quality/release', maker, { warehouseId: W, batchId: l.batchId });
      expect(rel.statusCode, rel.body).toBe(200);
    }
    await db().wmsVariantProjection.update({ where: { variantId: A }, data: { mrp: '900.00' } });
  });
  afterAll(async () => {
    await app.close();
  });

  it('hold → investigation → Super Admin release (race-safe, one release path)', async () => {
    const before = await summary();
    const h = await decided(batch.R1 ?? '', 10, 'RELEASE');
    expect(h.status).toBe('DISPOSITION_PENDING');
    expect((await summary()).quarantined).toBe(before.quarantined + 10);
    // D-78 C49
    const listed = data<{ id: string; product: { sku: string } | null; batchNo: string | null }[]>(await call(app, 'GET', `/wms/quarantine/holds?warehouseId=${W}&limit=100`, maker)).find((x) => x.id === h.id);
    expect(listed?.product?.sku).toBeTruthy();
    expect(listed?.batchNo).toBeTruthy();
    expect((await summary()).available).toBe(before.available - 10);

    // The generic release defers to the hold; quality.hold_release alone never releases quarantine.
    const generic = await call(app, 'POST', '/wms/stock/quality/release', superAdmin, { warehouseId: W, batchId: batch.R1, from: 'QUARANTINED' });
    expect(errorOf(generic).details?.reason).toBe('RELEASE_VIA_HOLD');
    expect((await call(app, 'POST', '/wms/stock/quality/release', maker, { warehouseId: W, batchId: batch.R1, from: 'QUARANTINED' })).statusCode).toBe(403);

    // QA user without inventory.quarantine_release cannot release; Super Admin ×10 → one.
    const body = { type: 'RELEASE', expectedVersion: h.version, reason: 'Investigation cleared the stock' };
    expect((await call(app, 'POST', `/wms/quarantine/holds/${h.id}/disposition`, qa, body)).statusCode).toBe(403);
    const res = await Promise.all(Array.from({ length: 10 }, () => call(app, 'POST', `/wms/quarantine/holds/${h.id}/disposition`, superAdmin, body)));
    expect(res.filter((x) => x.statusCode === 200)).toHaveLength(1);
    expect(res.filter((x) => x.statusCode === 409)).toHaveLength(9);
    const after = await hold(h.id);
    expect(after).toMatchObject({ status: 'CLOSED', outcome: 'RELEASED' });
    expect((await summary()).quarantined).toBe(before.quarantined);
    expect((await summary()).available).toBe(before.available);
  });

  it('SoD on the investigation; cancel puts the hold back; cancel hold returns stock', async () => {
    const before = await summary();
    const h = data<Hold>(
      await call(app, 'POST', '/wms/quarantine/holds', maker, { warehouseId: W, batchId: batch.R1, qty: 4, reasonCode: 'OTHER', notes: 'Suspicious seal on bags' }),
    );
    expect(errorOf(await call(app, 'POST', '/wms/quarantine/holds', maker, { warehouseId: W, batchId: batch.R1, qty: 9999, reasonCode: 'OTHER', notes: 'Too many units' })).details?.reason).toBe(
      'INSUFFICIENT_STOCK',
    );
    let i = data<Inv>(await call(app, 'POST', `/wms/quarantine/holds/${h.id}/investigation`, qa));
    expect((await call(app, 'POST', `/wms/quarantine/holds/${h.id}/investigation`, qa)).statusCode).toBe(409);
    expect(errorOf(await call(app, 'POST', `/wms/quarantine/investigations/${i.id}/submit`, qa, { expectedVersion: i.version })).details?.reason).toBe('FINDINGS_REQUIRED');
    i = data<Inv>(await call(app, 'PATCH', `/wms/quarantine/investigations/${i.id}`, qa, { expectedVersion: i.version, findings: 'Seal intact on recheck' }));
    i = data<Inv>(await call(app, 'POST', `/wms/quarantine/investigations/${i.id}/submit`, qa, { expectedVersion: i.version }));
    const cancelled = await call(app, 'POST', `/wms/quarantine/investigations/${i.id}/cancel`, qa, { expectedVersion: i.version, reason: 'Opened on the wrong hold' });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    const back = await hold(h.id);
    expect(back).toMatchObject({ status: 'ACTIVE', investigationId: null });
    expect((await call(app, 'POST', `/wms/quarantine/holds/${h.id}/cancel`, maker, { expectedVersion: back.version, reason: 'Raised in error' })).statusCode).toBe(403);
    const c = await call(app, 'POST', `/wms/quarantine/holds/${h.id}/cancel`, superAdmin, { expectedVersion: back.version, reason: 'Raised in error' });
    expect(c.statusCode, c.body).toBe(200);
    expect((await hold(h.id)).outcome).toBe('CANCELLED');
    expect((await summary()).available).toBe(before.available);

    // Escalate to QA → one deduped W15 exception.
    const h2 = data<Hold>(await call(app, 'POST', '/wms/quarantine/holds', maker, { warehouseId: W, batchId: batch.R1, qty: 1, reasonCode: 'CONTAMINATION', notes: 'Mould spots seen' }));
    await call(app, 'POST', `/wms/quarantine/holds/${h2.id}/escalate`, maker, { note: 'Needs QA today' });
    await call(app, 'POST', `/wms/quarantine/holds/${h2.id}/escalate`, maker, { note: 'Needs QA today, again' });
    expect(await db().wmsExceptionLink.count({ where: { refType: 'QUALITY_HOLD', refId: h2.id } })).toBe(1);
  });

  it('disposal of SOR expiry: QA → Finance (×10 race) → certificate posts, the vendor bears it', async () => {
    const before = await summary();
    const h = await decided(batch.D1 ?? '', 6, 'DISPOSAL');
    const missing = await call(app, 'POST', `/wms/quarantine/holds/${h.id}/disposition`, maker, {
      type: 'DISPOSAL',
      expectedVersion: h.version,
      reason: 'Destroy: moisture damage',
      reasonCode: 'EXPIRY',
    });
    expect(errorOf(missing).details?.reason).toBe('COST_REQUIRED');
    const opened = await call(app, 'POST', `/wms/quarantine/holds/${h.id}/disposition`, maker, {
      type: 'DISPOSAL',
      expectedVersion: h.version,
      reason: 'Destroy: moisture damage',
      reasonCode: 'EXPIRY',
      unitCostPaise: 50_000,
    });
    expect(opened.statusCode, opened.body).toBe(200);
    const woId = data<Hold>(opened).dispositionId ?? '';
    let wo = data<Doc>(await call(app, 'GET', `/wms/quarantine/write-offs/${woId}`, maker));
    expect(wo.vendorBornePaise).toBe(300_000);
    expect(wo.lines.every((l) => l.borneBy === 'VENDOR')).toBe(true);
    // A second disposition while the write-off is open is refused.
    expect(
      errorOf(
        await call(app, 'POST', `/wms/quarantine/holds/${h.id}/disposition`, maker, {
          type: 'DISPOSAL',
          expectedVersion: (await hold(h.id)).version,
          reason: 'Again',
          reasonCode: 'EXPIRY',
          unitCostPaise: 50_000,
        }),
      ).details?.reason,
    ).toBe('DISPOSITION_OPEN');

    wo = data<Doc>(await call(app, 'POST', `/wms/quarantine/write-offs/${woId}/submit`, maker, { expectedVersion: wo.version }));
    expect(wo.status).toBe('PENDING_QA');
    expect((await call(app, 'POST', `/admin/wms/quarantine/write-offs/${woId}/qa-approve`, maker, { expectedVersion: wo.version })).statusCode).toBe(403);
    wo = data<Doc>(await call(app, 'POST', `/admin/wms/quarantine/write-offs/${woId}/qa-approve`, qa, { expectedVersion: wo.version }));
    expect(wo.status).toBe('PENDING_FINANCE');
    const fin = await Promise.all(
      Array.from({ length: 10 }, () => call(app, 'POST', `/admin/wms/quarantine/write-offs/${woId}/finance-approve`, finance, { expectedVersion: wo.version })),
    );
    expect(fin.filter((x) => x.statusCode === 200)).toHaveLength(1);
    wo = data<Doc>(await call(app, 'GET', `/wms/quarantine/write-offs/${woId}`, maker));
    expect(wo.status).toBe('APPROVED');
    expect((await summary()).quarantined).toBe(before.quarantined + 6);

    const posted = await call(app, 'POST', `/wms/quarantine/write-offs/${woId}/certificate`, maker, { expectedVersion: wo.version, receipt: receipt(maker) });
    expect(posted.statusCode, posted.body).toBe(200);
    expect(data<Doc>(posted).status).toBe('POSTED');
    expect((await summary()).quarantined).toBe(before.quarantined);
    expect(await hold(h.id)).toMatchObject({ status: 'CLOSED', outcome: 'DISPOSED' });
    // D-84: the goods were the vendor's and it is not paid for them. A charge on top made it pay twice.
    expect((await outbox(app, 'warehouse.vendor_charge_raised.v1', W)).filter((e) => e.sourceId === woId)).toEqual([]);
    expect(await db().wmsTitleEvent.count({ where: { sourceId: woId } })).toBe(0);
  });

  it('D-79 P11 damage incident from a hold: raise (×5 race) → vendor choice → carry out; cancel; FarmX stock refused', async () => {
    const raiser = staff([...BASE, 'inventory.exception_raise', 'inventory.write_off']);
    const onHold = async (batchId: string | undefined) =>
      data<Hold>(await call(app, 'POST', '/wms/quarantine/holds', maker, { warehouseId: W, batchId, qty: 1, reasonCode: 'DAMAGE', notes: 'Torn bag at the rack' })).id;
    const raise = (sourceId: string) =>
      call(app, 'POST', '/wms/stock/damage-incidents', raiser, { sourceType: 'HOLD', sourceId, responsibility: 'VENDOR', returnFreight: 500, destructionFee: 200 }, { 'idempotency-key': randomUUID() });
    interface Incident {
      incidentId: string;
      incidentNo: string;
      status: string;
      cancelled: boolean;
      version: number;
      dispositionNo: string | null;
    }
    const get = async (id: string) => {
      const r = await call(app, 'GET', `/wms/stock/damage-incidents/${id}`, raiser);
      expect(r.statusCode, r.body).toBe(200);
      return data<Incident>(r);
    };
    const execute = (i: Incident, dispositionId: string) => call(app, 'POST', `/wms/dispositions/${i.incidentId}/execute`, raiser, { dispositionId, expectedVersion: i.version });

    const source = await onHold(batch.D1);
    const raised = await Promise.all(Array.from({ length: 5 }, () => raise(source)));
    expect(raised.map((r) => r.statusCode), raised[0]?.body).toEqual([201, 201, 201, 201, 201]);
    const ids = new Set(raised.map((r) => data<Incident>(r).incidentId));
    expect(ids.size).toBe(1);
    const [id = ''] = ids;
    let i = await get(id);
    expect(i).toMatchObject({ status: 'AWAITING_ELECTION', cancelled: false });
    const listed = await call(app, 'GET', `/wms/stock/damage-incidents?warehouseId=${W}&status=AWAITING_ELECTION`, raiser);
    expect(data<Incident[]>(listed).map((x) => x.incidentId)).toEqual([id]);
    expect(errorOf(await execute(i, randomUUID())).details?.reason).toBe('NOT_CHOSEN');

    await app.diContainer.resolve('vendorDamage').elect({ userId: randomUUID(), vendorId, ip: '127.0.0.1', requestId: 'it' }, id, { election: 'DESTROY' });
    i = await get(id);
    expect(i.status).toBe('DESTROY_CHOSEN');
    const queue = await call(app, 'GET', `/wms/dispositions?warehouseId=${W}`, raiser);
    expect(data<Incident[]>(queue).map((x) => x.incidentId)).toEqual([id]);
    expect(errorOf(await execute(i, randomUUID())).details?.reason).toBe('DISPOSITION_NOT_DONE');
    // The write-off of this batch posted with its certificate in the test above.
    const wo = await db().wmsWriteOff.findFirstOrThrow({ where: { batchId: batch.D1, status: 'POSTED' } });
    const done = await execute(i, wo.id);
    expect(done.statusCode, done.body).toBe(200);
    expect(data<Incident>(done)).toMatchObject({ status: 'CLOSED', dispositionNo: wo.woNo });

    const second = data<Incident>(await raise(await onHold(batch.D1)));
    const cancelled = await call(app, 'POST', `/wms/stock/damage-incidents/${second.incidentId}/cancel`, raiser, { reason: 'Raised on the wrong hold', expectedVersion: second.version });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(data<Incident>(cancelled)).toMatchObject({ status: 'CLOSED', cancelled: true });

    expect(errorOf(await raise(await onHold(batch.R1))).details?.reason).toBe('NOT_VENDOR_STOCK');
    const events = (await outbox(app, 'warehouse.vendor_damage_changed.v1', W)).map((e) => [e.incidentId, e.change, e.status]);
    expect(events).toEqual([
      [id, 'RAISED', 'AWAITING_ELECTION'],
      [id, 'EXECUTED', 'CLOSED'],
      [second.incidentId, 'RAISED', 'AWAITING_ELECTION'],
      [second.incidentId, 'CANCELLED', 'CANCELLED'],
    ]);
  });

  it('expired SOR stock → RTV (×5 race) → approve issues a delivery challan → dispatch (×10 race) → close', async () => {
    await db().wmsBatch.update({ where: { id: batch.E1 }, data: { expiryDate: new Date('2026-01-01T00:00:00Z') } });
    await db().wmsStockPosition.updateMany({ where: { batchId: batch.E1 }, data: { expiryDate: new Date('2026-01-01T00:00:00Z') } });
    await app.diContainer.resolve('stockJobs').expire();
    const list = await call(app, 'GET', `/wms/quarantine/expiry?warehouseId=${W}&bucket=expired`, maker);
    expect(list.statusCode, list.body).toBe(200);
    expect(data<{ batch: { id: string }; expired: number; rtvEligible: boolean }[]>(list).find((r) => r.batch.id === batch.E1)).toMatchObject({ expired: 12, rtvEligible: true });
    const before = await summary();

    const body = { type: 'RTV', warehouseId: W, batchId: batch.E1, fromStatus: 'EXPIRED', reason: 'Expired consignment stock back to the vendor' };
    const made = await Promise.all(Array.from({ length: 5 }, () => call(app, 'POST', '/wms/quarantine/dispositions', maker, body)));
    expect(made.filter((x) => x.statusCode === 201)).toHaveLength(1);
    expect(made.filter((x) => x.statusCode === 409)).toHaveLength(4);
    const first = made.find((x) => x.statusCode === 201);
    if (first === undefined) throw new Error('no return created');
    let rtv = data<Doc>(first);
    expect(rtv.status).toBe('DRAFT');

    expect((await call(app, 'POST', `/admin/wms/quarantine/vendor-returns/${rtv.id}/approve`, maker, { expectedVersion: rtv.version })).statusCode).toBe(403);
    const approved = await call(app, 'POST', `/admin/wms/quarantine/vendor-returns/${rtv.id}/approve`, finance, { expectedVersion: rtv.version });
    expect(approved.statusCode, approved.body).toBe(200);
    rtv = data<Doc>(approved);
    expect(rtv.status).toBe('APPROVED');
    // D-84: the goods are still the vendor's, so they go back on a challan; nothing was bought.
    expect(rtv).toMatchObject({ challanNo: expect.stringMatching(/^RDC-\d{4}-\d{4,}$/) as string, debitNoteId: null });

    const disp = await Promise.all(
      Array.from({ length: 10 }, () => call(app, 'POST', `/wms/quarantine/vendor-returns/${rtv.id}/dispatch`, maker, { expectedVersion: rtv.version })),
    );
    expect(disp.filter((x) => x.statusCode === 200)).toHaveLength(1);
    expect((await summary()).expired).toBe(before.expired - 12);
    rtv = data<Doc>(await call(app, 'GET', `/wms/quarantine/vendor-returns/${rtv.id}`, maker));
    const closed = await call(app, 'POST', `/wms/quarantine/vendor-returns/${rtv.id}/close`, maker, { expectedVersion: rtv.version, vendorRef: `CN-${TAG}` });
    expect(data<Doc>(closed).status).toBe('CLOSED');
    const pdf = await call(app, 'GET', `/wms/quarantine/vendor-returns/${rtv.id}/pdf`, maker);
    expect(pdf.headers['content-type']).toBe('application/pdf');

    const k = await call(app, 'GET', `/wms/quarantine/kpis?warehouseId=${W}`, maker);
    expect(k.statusCode, k.body).toBe(200);
    expect(data<{ holds: { open: number } }>(k).holds.open).toBeGreaterThanOrEqual(1);
  });
});
