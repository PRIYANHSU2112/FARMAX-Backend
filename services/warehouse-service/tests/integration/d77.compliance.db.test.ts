import { createHmac, randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { FulfilmentFacts } from '../../src/adapters/order-client.js';
import {
  DB_URL,
  INTERNAL_TOKEN,
  buildTestApp,
  call,
  data,
  deliver,
  errorOf,
  inventoryCutover,
  orderService,
  productFacts,
  randomCode,
  staff,
} from './harness.js';

/** D-77 W20: rule versions (maker ≠ checker, effective-dated), buyer licence reuse, flags, e-way register, queue. */
let app: FastifyInstance;
const OPS = [
  'warehouse.view',
  'warehouse.configure',
  'warehouse.create',
  'inventory.view',
  'inventory.receive',
  'inventory.exception_raise',
  'quality.hold_release',
  'fulfilment.view',
  'fulfilment.manage',
  'logistics.dispatch_assign',
  'compliance.review',
  'compliance.rule_approve',
];
const maker = staff(OPS);
const checker = staff(['fulfilment.view', 'compliance.review', 'compliance.rule_approve']);
const reviewerOnly = staff(['fulfilment.view', 'compliance.review']);
const TAG = randomUUID().slice(0, 4).toUpperCase();
const SCHEDULE = `Q${TAG.slice(0, 3)}`;
const KEY = `IT_DL_${TAG}`;
const V = randomUUID();
const BUYER = randomUUID();
const PIN = '534001';
let W = '';

const db = () => app.diContainer.resolve('db');
const reason = (r: Parameters<typeof errorOf>[0]) => errorOf(r).details?.reason;
const receipt = (uploaderId: string) => {
  const body = Buffer.from(
    JSON.stringify({
      purpose: 'wms_document',
      key: `test/wms/${randomCode('dl')}.pdf`,
      uploaderId,
      kind: 'document',
      mime: 'application/pdf',
      size: 4096,
      fileName: 'licence.pdf',
      scanStatus: 'CLEAN',
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
  ).toString('base64url');
  return `${body}.${createHmac('sha256', INTERNAL_TOKEN).update(body).digest('base64url')}`;
};

const facts = (orderId: string, orderNo: string, qty: number): FulfilmentFacts => ({
  orderId,
  orderNo,
  userId: BUYER,
  farmId: randomUUID(),
  channel: 'APP',
  status: 'CONFIRMED',
  fulfilmentStage: null,
  paymentStatus: 'PAID',
  paymentMethod: 'ONLINE',
  refundStatus: 'NONE',
  customerPoRef: null,
  deliveryPromise: null,
  placedAt: new Date().toISOString(),
  paidAt: new Date().toISOString(),
  confirmedAt: new Date().toISOString(),
  totals: { grandTotal: '500.00', itemSubtotal: '500.00', freight: '0.00' },
  customer: { name: 'Ravi Kumar', phone: '+919999900000', farmName: 'Sri Lakshmi Poultry', farmCode: 'FARM-001', gstin: null },
  shipTo: {
    name: 'Ravi Kumar',
    phone: '+919999900000',
    line1: 'Survey 12',
    line2: null,
    landmark: null,
    village: 'Pedavegi',
    mandal: null,
    district: 'Eluru',
    stateCode: '37',
    pinCode: PIN,
    latitude: 16.71,
    longitude: 81.1,
    formatted: 'Survey 12, Pedavegi, Eluru',
  },
  lines: [
    {
      lineNo: 1,
      variantId: V,
      productId: randomUUID(),
      sku: 'DL-1',
      name: 'Regulated drug 100 ml',
      temperatureClass: 'AMB',
      qty,
      cancelledQty: 0,
      unitPrice: '250.00',
      lineTotal: (250 * qty).toFixed(2),
    },
  ],
  payment: { method: 'ONLINE', instrument: 'upi', providerRefMasked: '••••1234', capturedAt: new Date().toISOString() },
  version: 1,
});

/** placed → paid → committed → confirmed for BUYER; returns the compliance case. */
const placeOrder = async () => {
  const orderId = randomUUID();
  const orderNo = `ORD-26-${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;
  const reservationId = randomUUID();
  const lines = [{ variantId: V, qty: 1, warehouseId: W }];
  orderService.facts.set(orderId, facts(orderId, orderNo, 1));
  await deliver(app, 'order.placed.v1', {
    orderId,
    orderNo,
    userId: BUYER,
    farmId: randomUUID(),
    grandTotal: '250.00',
    paymentDueAt: new Date().toISOString(),
    shipTo: { name: 'Ravi Kumar', district: 'Eluru', pinCode: PIN },
  });
  await deliver(app, 'order.paid.v1', { orderId, orderNo, reservationId, paymentId: randomUUID(), amount: '250.00' });
  await deliver(app, 'inventory.reservation_committed.v1', { reservationId, orderRef: orderId, recovered: false, lines });
  await deliver(app, 'order.confirmed.v1', {
    orderId,
    orderNo,
    reservationId,
    confirmedAt: new Date().toISOString(),
    lines: [{ lineNo: 1, variantId: V, qty: 1 }],
  });
  const c = await db().wmsComplianceCase.findUniqueOrThrow({ where: { orderId }, include: { checks: true } });
  return { orderId, case: c };
};

interface Rule {
  id: string;
  status: string;
  state: string;
  version: number;
  effectiveFrom: string;
}

describe.skipIf(DB_URL === undefined)('D-77 W20 compliance against Postgres', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    inventoryCutover.mode = 'WMS';
    productFacts.set(V, {
      variantId: V,
      productId: randomUUID(),
      sku: `DL-${TAG}`,
      barcode: null,
      productName: 'Regulated drug',
      variantName: '100 ml',
      manufacturerName: null,
      packSize: '100.000',
      packUnit: 'ML',
      isPrescriptionRequired: false,
      temperatureClass: 'AMB',
      shelfLifeMonths: 24,
      isActive: true,
      categoryId: randomUUID(),
      categoryPath: [randomUUID()],
      brandId: randomUUID(),
      brandName: 'VetCare',
      hsnCode: '3004',
      gstRate: '12.00',
      weightGrams: 120,
      minOrderQty: 1,
      maxOrderQty: null,
      drugSchedule: SCHEDULE,
      version: 1,
    });
    await app.diContainer.resolve('stockService').ensureVariants([V]);
    W = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', maker, {
        code: randomCode('cm'),
        name: 'IT Compliance',
        type: 'DEPOT',
        addressLine: 'Plot 9, Industrial Estate',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: PIN,
        temperatureClasses: ['AMB'],
      }),
    ).id;
  });
  afterAll(async () => {
    await app.close();
  });

  it('rule versions: one draft per key, maker ≠ checker, one approve wins, future version is scheduled', async () => {
    const body = {
      ruleKey: KEY,
      name: 'Drug licence for test schedule',
      appliesWhen: { drugSchedules: [SCHEDULE] },
      requiredChecks: ['DRUG_LICENCE'],
      legalBasis: 'Drugs Rules 1945, Form 20B / 21B',
      effectiveFrom: new Date().toISOString(),
    };
    const past = await call(app, 'POST', '/admin/wms/compliance/rules', maker, { ...body, effectiveFrom: '2020-01-01T00:00:00.000Z' });
    expect(past.statusCode).toBe(422);
    const created = await call(app, 'POST', '/admin/wms/compliance/rules', maker, body);
    expect(created.statusCode, created.body).toBe(201);
    const r = data<Rule>(created);
    expect(r).toMatchObject({ status: 'DRAFT', state: 'DRAFT' });
    expect(reason(await call(app, 'POST', '/admin/wms/compliance/rules', maker, body))).toBe('DRAFT_EXISTS');
    const sub = data<Rule>(await call(app, 'POST', `/admin/wms/compliance/rules/${r.id}/submit`, maker, { expectedVersion: r.version }));
    expect(sub.status).toBe('PENDING_APPROVAL');
    expect((await call(app, 'POST', `/admin/wms/compliance/rules/${r.id}/approve`, maker, { expectedVersion: sub.version })).statusCode).toBe(403);
    expect((await call(app, 'POST', `/admin/wms/compliance/rules/${r.id}/approve`, reviewerOnly, { expectedVersion: sub.version })).statusCode).toBe(403);
    const ten = await Promise.all(
      Array.from({ length: 10 }, () => call(app, 'POST', `/admin/wms/compliance/rules/${r.id}/approve`, checker, { expectedVersion: sub.version })),
    );
    expect(ten.filter((x) => x.statusCode === 200)).toHaveLength(1);
    expect(ten.filter((x) => x.statusCode === 409)).toHaveLength(9);
    const registry = data<{ ruleKey: string; id: string }[]>(await call(app, 'GET', '/wms/compliance/registry', maker));
    expect(registry.find((x) => x.ruleKey === KEY)?.id).toBe(r.id);

    // A switch-off version effective tomorrow does not apply today.
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    const v2 = data<Rule>(await call(app, 'POST', '/admin/wms/compliance/rules', maker, { ...body, isActive: false, effectiveFrom: tomorrow }));
    const v2s = data<Rule>(await call(app, 'POST', `/admin/wms/compliance/rules/${v2.id}/submit`, maker, { expectedVersion: v2.version }));
    const v2a = data<Rule>(await call(app, 'POST', `/admin/wms/compliance/rules/${v2.id}/approve`, checker, { expectedVersion: v2s.version }));
    expect(v2a.state).toBe('SCHEDULED');
    const list = data<Rule[]>(await call(app, 'GET', `/admin/wms/compliance/rules?ruleKey=${KEY}`, maker));
    expect(list.map((x) => x.state).sort()).toEqual(['IN_FORCE', 'SCHEDULED']);
    // The old single-row PUT is gone.
    expect((await call(app, 'PUT', `/admin/wms/compliance/registry/${KEY}`, maker, {})).statusCode).toBe(404);
  });

  it('buyer licence verified once is reused on the next order; an open compliance flag blocks approval', async () => {
    const first = await placeOrder();
    const chk = first.case.checks.find((c) => c.type === 'DRUG_LICENCE');
    expect(chk?.status).toBe('PENDING');
    const doc = await call(app, 'POST', `/wms/compliance/cases/${first.case.id}/documents`, maker, {
      checkId: chk?.id,
      receipt: receipt(maker),
      documentNo: `AP/20B/${TAG}`,
      issuerName: 'Drugs Control Administration, AP',
      validUntil: '2030-12-31',
    });
    expect(doc.statusCode, doc.body).toBe(200);
    // The uploader cannot verify; another reviewer can (and the licence joins the register).
    expect((await call(app, 'POST', `/wms/compliance/cases/${first.case.id}/checks/${chk?.id ?? ''}/decision`, maker, { decision: 'VERIFIED' })).statusCode).toBe(403);
    const ok = await call(app, 'POST', `/wms/compliance/cases/${first.case.id}/checks/${chk?.id ?? ''}/decision`, checker, { decision: 'VERIFIED' });
    expect(ok.statusCode, ok.body).toBe(200);
    const reg = data<{ licenceNo: string; state: string }[]>(
      await call(app, 'GET', `/admin/wms/compliance/buyer-licences?customerUserId=${BUYER}`, checker),
    );
    expect(reg).toEqual([expect.objectContaining({ licenceNo: `AP/20B/${TAG}`, state: 'VALID' })]);
    expect((await call(app, 'GET', '/admin/wms/compliance/buyer-licences', staff(['fulfilment.view']))).statusCode).toBe(403);

    const second = await placeOrder();
    expect(second.case.checks.find((c) => c.type === 'DRUG_LICENCE')).toMatchObject({
      status: 'VERIFIED',
      documentNo: `AP/20B/${TAG}`,
    });
    // Still a human decision: a compliance flag on the order blocks it.
    const ex = await call(app, 'POST', '/admin/wms/fulfilment/exceptions', maker, {
      type: 'COMPLIANCE',
      warehouseId: W,
      title: 'Licence address differs from the farm address',
      links: [{ refType: 'ORDER', refId: second.orderId }],
    });
    expect(ex.statusCode, ex.body).toBe(201);
    const c2 = data<{ version: number }>(await call(app, 'GET', `/wms/compliance/cases/${second.case.id}`, maker));
    const blocked = await call(app, 'POST', `/wms/compliance/cases/${second.case.id}/decision`, checker, {
      decision: 'APPROVE',
      expectedVersion: c2.version,
    });
    expect(reason(blocked)).toBe('COMPLIANCE_FLAG');

    const kpis = data<{ blockedOrders: number }>(await call(app, 'GET', `/wms/compliance/kpis?warehouseId=${W}`, maker));
    expect(kpis.blockedOrders).toBeGreaterThanOrEqual(2);
    // D-78 C48 / N20 / N22
    const cov = (kpis as unknown as { coverage: Record<string, number | null> }).coverage;
    expect(Object.keys(cov).sort()).toEqual(['coaVerifiedPct', 'licencesValidPct', 'rxDocumentedPct']);
    const trail = await call(app, 'GET', `/wms/compliance/audit?warehouseId=${W}&page=1&limit=50`, maker);
    expect(trail.statusCode, trail.body).toBe(200);
    const tb = trail.json<{ data: { entityType: string; result: string }[]; meta: { total: number } }>();
    expect(tb.data.every((r) => r.entityType !== 'compliance_rule' && r.result === 'SUCCESS')).toBe(true);
    expect((await call(app, 'GET', `/wms/compliance/audit?from=2026-01-01&to=2026-06-01`, maker)).statusCode).toBe(422);
    const rx = await call(app, 'GET', `/wms/compliance/prescriptions?warehouseId=${W}`, maker);
    expect(rx.statusCode, rx.body).toBe(200);
    expect(rx.json<{ data: { status: string }[] }>().data.every((r) => ['VALID', 'EXPIRED', 'PENDING', 'REJECTED'].includes(r.status))).toBe(true);
  });

  it('e-way register: replace, Part-B, one extension wins, flag blocks, queue + review marks', async () => {
    const subjectId = randomUUID();
    const record = (ewbNo: string, hours: number) =>
      app.diContainer.resolve('runInTransaction')((tx) =>
        app.diContainer.resolve('ewayBills').recordInTx(tx, maker, {
          subjectType: 'SHIPMENT',
          subjectId,
          subjectNo: `SH-${TAG}`,
          warehouseId: W,
          ewbNo,
          validUntil: new Date(Date.now() + hours * 3_600_000),
        }),
      );
    const old = await record('111111111111', 30);
    const bill = await record('222222222222', 2);
    expect((await db().wmsEwayBill.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('CANCELLED');

    const list = data<{ id: string; status: string }[]>(
      await call(app, 'GET', `/wms/compliance/eway-bills?warehouseId=${W}&status=EXPIRING`, maker),
    );
    expect(list.map((x) => x.id)).toContain(bill.id);
    const partB = await call(app, 'POST', `/wms/compliance/eway-bills/${bill.id}/part-b`, maker, {
      expectedVersion: 0,
      vehicleNo: 'AP39 TB 1234',
      reason: 'Breakdown at Hanuman Junction, goods moved to a new truck',
    });
    expect(partB.statusCode, partB.body).toBe(200);
    expect(data<{ vehicleNo: string }>(partB).vehicleNo).toBe('AP39TB1234');

    const until = new Date(Date.now() + 48 * 3_600_000).toISOString();
    const ext = { expectedVersion: 1, validUntil: until, reason: 'Road closed near Gannavaram, detour', remainingKm: 120, currentPlace: 'Gannavaram' };
    const ten = await Promise.all(Array.from({ length: 10 }, () => call(app, 'POST', `/wms/compliance/eway-bills/${bill.id}/extend`, maker, ext)));
    expect(ten.filter((x) => x.statusCode === 200)).toHaveLength(1);
    expect(ten.filter((x) => x.statusCode === 409)).toHaveLength(9);
    const detail = data<{ status: string; history: { kind: string }[] }>(await call(app, 'GET', `/admin/wms/compliance/eway-bills/${bill.id}`, maker));
    expect(detail.status).toBe('ACTIVE');
    expect(detail.history.map((h) => h.kind)).toEqual(['RECORDED', 'PART_B', 'EXTENDED']);
    // Scoped staff of another warehouse see nothing.
    expect((await call(app, 'GET', `/wms/compliance/eway-bills/${bill.id}`, staff([], { [randomUUID()]: ['fulfilment.view'] }))).statusCode).toBe(404);

    await call(app, 'POST', '/admin/wms/fulfilment/exceptions', maker, {
      type: 'COMPLIANCE',
      warehouseId: W,
      title: 'E-way bill vehicle does not match the trip',
      links: [{ refType: 'EWAY_BILL', refId: bill.id }],
    });
    expect(
      reason(
        await call(app, 'POST', `/wms/compliance/eway-bills/${bill.id}/part-b`, maker, {
          expectedVersion: 2,
          vehicleNo: 'AP39TB9999',
          reason: 'Second transhipment after the first breakdown',
        }),
      ),
    ).toBe('COMPLIANCE_FLAG');

    // Queue: an expiring bill (record a fresh one) + open cases; review mark shows on the row.
    const soon = await app.diContainer.resolve('runInTransaction')((tx) =>
      app.diContainer.resolve('ewayBills').recordInTx(tx, maker, {
        subjectType: 'RTV',
        subjectId: randomUUID(),
        subjectNo: `RTV-${TAG}`,
        warehouseId: W,
        ewbNo: '333333333333',
        validUntil: new Date(Date.now() + 3_600_000),
      }),
    );
    const rev = await call(app, 'POST', '/admin/wms/compliance/reviews', checker, {
      targetType: 'EWAY_BILL',
      targetId: soon.id,
      remarks: 'Checked with the transporter; extension requested',
    });
    expect(rev.statusCode, rev.body).toBe(201);
    const queue = data<{ type: string; id: string; lastReview: { reviewedBy: string } | null }[]>(
      await call(app, 'GET', `/wms/compliance/queue?warehouseId=${W}&limit=100`, maker),
    );
    expect(queue.find((x) => x.id === soon.id)?.lastReview?.reviewedBy).toBe(checker);
    expect(queue.some((x) => x.type === 'ORD')).toBe(true);
    const only = data<{ type: string }[]>(await call(app, 'GET', `/wms/compliance/queue?warehouseId=${W}&type=EWB`, maker));
    expect(new Set(only.map((x) => x.type))).toEqual(new Set(['EWB']));
    // D-78 N21: register (e-way bills only here, newest first; paged).
    const reg = await call(app, 'GET', `/wms/compliance/documents?warehouseId=${W}&docType=EWAY_BILL&limit=1`, maker);
    expect(reg.statusCode, reg.body).toBe(200);
    const regBody = reg.json<{ data: { docType: string }[]; meta: { nextCursor: string | null } }>();
    expect(regBody.data.map((x) => x.docType)).toEqual(['EWAY_BILL']);
    if (regBody.meta.nextCursor !== null) {
      const next = data<{ docType: string }[]>(await call(app, 'GET', `/wms/compliance/documents?warehouseId=${W}&docType=EWAY_BILL&limit=1&cursor=${regBody.meta.nextCursor}`, maker));
      expect(next.length).toBeLessThanOrEqual(1);
    }
    expect((await call(app, 'GET', `/admin/wms/compliance/documents?warehouseId=${W}`, maker)).statusCode).toBe(200);
    expect(data<{ eWayToReview: number }>(await call(app, 'GET', `/wms/compliance/kpis?warehouseId=${W}`, maker)).eWayToReview).toBeGreaterThanOrEqual(1);
  });
});
