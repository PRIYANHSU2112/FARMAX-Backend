import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { istDateOf, plusDays } from '../../src/features/bookings/bookings.rules.js';
import {
  DB_URL,
  OTP_OK,
  addFarm,
  addProduct,
  buildTestApp,
  call,
  customer,
  data,
  errorOf,
  placedOrders,
  staff,
  supplied,
  vendorMember,
} from './harness.js';

/** D-79 P9: Schedule a Call → vendor lead desk → assisted order, isolation, concurrency, leave, disputes. */
describe.skipIf(DB_URL === undefined)('call-service vendor leads (Postgres + Redis)', () => {
  let app: FastifyInstance;
  const configurer = staff('sales.view', 'sales.configure');
  const desk = staff('leads.view', 'leads.manage');
  const vendorId = randomUUID();
  const otherVendor = randomUUID();
  const manager = vendorMember(vendorId, 'vendor_leads.view', 'vendor_leads.manage');
  const outsider = vendorMember(otherVendor, 'vendor_leads.view', 'vendor_leads.manage');
  const key = () => ({ 'idempotency-key': `k-${randomUUID()}` });
  const day = () => plusDays(istDateOf(new Date()), 2);

  /** A vendor rep (SALES_REP) for `brandId`, bookable all week, with a login holding the field keys. */
  const newRep = async (brandId: string, name: string) => {
    const userId = vendorMember(vendorId, 'vendor_leads.view', 'vendor_leads.field');
    const res = await call(app, 'POST', '/calls/admin/experts', {
      user: configurer,
      payload: { userId, type: 'SALES_REP', displayName: name, languages: ['en'], channels: ['PHONE'], brandIds: [brandId], maxPerDay: 20, vendorId },
    });
    expect(res.statusCode).toBe(201);
    const id = data<{ id: string }>(res).id;
    const put = await call(app, 'PUT', `/vendor/reps/${id}/availability`, {
      user: manager,
      payload: { windows: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start: '00:00', end: '23:30' })), callTypes: ['VOICE'], pinCodes: ['534211'], dailyCap: 20 },
    });
    expect(put.statusCode).toBe(200);
    return { id, userId };
  };

  /** A farmer, farm, product of `brandId` supplied by the vendor; slots of `date`. */
  const newFarmer = (brandId: string) => {
    const farmer = customer();
    const farmId = addFarm(farmer, ['BROILER']);
    const productId = addProduct({ brandId, categoryId: randomUUID() });
    const variantId = randomUUID();
    supplied.set(`${vendorId}:${productId}`, { variantId, productId, pack: '1000 doses' });
    return { farmer, farmId, productId, variantId };
  };

  const slotsOf = async (f: ReturnType<typeof newFarmer>, date = day()) => {
    const res = await call(app, 'GET', `/calls/availability/slots?productId=${f.productId}&farmId=${f.farmId}&channel=PHONE&language=en&date=${date}`, { user: f.farmer });
    expect(res.statusCode).toBe(200);
    return data<{ slots: { startAt: string }[] }>(res).slots;
  };

  const book = async (f: ReturnType<typeof newFarmer>, startAt: string, extra: object = {}, consents = { routing: true, shareWithBrand: true, recording: false }) => {
    const hold = await call(app, 'POST', '/calls/holds', { user: f.farmer, payload: { productId: f.productId, variantId: f.variantId, farmId: f.farmId, channel: 'PHONE', language: 'en', startAt, ...extra } });
    expect(hold.statusCode).toBe(201);
    const holdId = data<{ holdId: string }>(hold).holdId;
    const res = await call(app, 'POST', '/calls/bookings', { user: f.farmer, payload: { holdId, intents: ['PACK_SIZE'], quantity: 20, quantityUnit: 'doses', timeframe: 'THIS_WEEK', consents } });
    expect(res.statusCode).toBe(201);
    return holdId;
  };

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });

  it('vendor routes: 401 without a token, 403 for a customer or staff, 403 without a vendor grant', async () => {
    expect((await call(app, 'GET', '/vendor/leads')).statusCode).toBe(401);
    expect((await call(app, 'GET', '/vendor/leads', { user: customer() })).statusCode).toBe(403);
    expect((await call(app, 'GET', '/vendor/leads', { user: desk })).statusCode).toBe(403);
    expect((await call(app, 'GET', '/vendor/leads', { user: vendorMember(vendorId) })).statusCode).toBe(403);
  });

  it('booking → lead → acknowledge → manual call → assisted order → converted', async () => {
    const brandId = randomUUID();
    const rep = await newRep(brandId, 'Anil Varma');
    const f = newFarmer(brandId);
    const [slot] = await slotsOf(f);
    expect(slot).toBeDefined();
    const leadId = await book(f, slot?.startAt ?? '');

    // Queue: own vendor sees it with a score; another vendor never does (list or by id).
    const mine = data<{ leadId: string; score: number; status: string; repId: string }[]>(await call(app, 'GET', '/vendor/leads?limit=100', { user: manager }));
    const row = mine.find((r) => r.leadId === leadId);
    expect(row).toMatchObject({ status: 'NEW', repId: rep.id });
    expect(row?.score).toBeGreaterThan(0);
    expect(data<{ leadId: string }[]>(await call(app, 'GET', '/vendor/leads?limit=100', { user: outsider })).some((r) => r.leadId === leadId)).toBe(false);
    expect((await call(app, 'GET', `/vendor/leads/${leadId}`, { user: outsider })).statusCode).toBe(404);

    const card = data<{ farmBand: string; priceTiers: unknown[]; consent: { calls: boolean }; enquiry: string }>(await call(app, 'GET', `/vendor/leads/${leadId}`, { user: manager }));
    expect(card.farmBand).toBe('50,000+ birds');
    expect(card.priceTiers).toHaveLength(2);
    expect(card.consent.calls).toBe(true);
    expect(JSON.stringify(card)).not.toContain('Venkata');

    // The number only for the assigned rep, only after acknowledgement.
    const notRep = await call(app, 'POST', `/vendor/leads/${leadId}/calls`, { user: manager });
    expect([notRep.statusCode, errorOf(notRep).details?.reason]).toEqual([403, 'NOT_ASSIGNED_REP']);
    const early = await call(app, 'POST', `/vendor/leads/${leadId}/calls`, { user: rep.userId });
    expect([early.statusCode, errorOf(early).details?.reason]).toEqual([409, 'ACK_FIRST']);
    expect(data<{ status: string }>(await call(app, 'POST', `/vendor/leads/${leadId}/acknowledge`, { user: rep.userId })).status).toBe('ACKNOWLEDGED');
    expect((await call(app, 'POST', `/vendor/leads/${leadId}/acknowledge`, { user: rep.userId })).statusCode).toBe(200);
    const noCall = await call(app, 'POST', `/vendor/leads/${leadId}/disposition`, { user: rep.userId, payload: { disposition: 'NEEDS_SAMPLE', notes: 'x' } });
    expect(errorOf(noCall).details?.reason).toBe('CALL_FIRST');
    const started = data<{ phone: string; callId: string; state: string }>(await call(app, 'POST', `/vendor/leads/${leadId}/calls`, { user: rep.userId }));
    expect(started).toMatchObject({ phone: '9876543210', state: 'DIALING' });
    expect(data<{ link: string }>(await call(app, 'POST', `/vendor/leads/${leadId}/whatsapp`, { user: rep.userId })).link).toMatch(/^https:\/\/wa\.me\/919876543210\?text=/);

    // Assisted order: the farmer's own price, their OTP, the order, lead converted.
    const built = data<{ assistedOrderId: string; total: string; status: string }>(await call(app, 'POST', `/vendor/leads/${leadId}/assisted-orders`, { user: rep.userId, payload: { quantity: 20 } }));
    expect(built).toMatchObject({ total: '2000.00', status: 'DRAFT' });
    const noOtp = await call(app, 'POST', `/vendor/assisted-orders/${built.assistedOrderId}/confirm`, { user: rep.userId, headers: key(), payload: { otp: OTP_OK } });
    expect(errorOf(noOtp).details?.reason).toBe('OTP_FIRST');
    expect(data<{ status: string }>(await call(app, 'POST', `/vendor/assisted-orders/${built.assistedOrderId}/otp`, { user: rep.userId, headers: key() })).status).toBe('OTP_SENT');
    expect((await call(app, 'POST', `/vendor/assisted-orders/${built.assistedOrderId}/confirm`, { user: rep.userId, headers: key(), payload: { otp: '000000' } })).statusCode).toBe(422);
    const done = data<{ status: string; orderId: string }>(await call(app, 'POST', `/vendor/assisted-orders/${built.assistedOrderId}/confirm`, { user: rep.userId, headers: key(), payload: { otp: OTP_OK } }));
    expect(done.status).toBe('CONFIRMED');
    const again = data<{ orderId: string }>(await call(app, 'POST', `/vendor/assisted-orders/${built.assistedOrderId}/confirm`, { user: rep.userId, headers: key(), payload: { otp: OTP_OK } }));
    expect(again.orderId).toBe(done.orderId);
    expect(placedOrders.get(`ao:${built.assistedOrderId}`)?.lines).toEqual([{ variantId: f.variantId, qty: 20 }]);
    expect(data<{ status: string; orderId: string }>(await call(app, 'GET', `/vendor/leads/${leadId}`, { user: manager }))).toMatchObject({ status: 'CONVERTED', orderId: done.orderId });

    // Field app: my orders; funnel; export.
    expect(data<{ assistedOrderId: string }[]>(await call(app, 'GET', '/field/orders', { user: rep.userId })).map((o) => o.assistedOrderId)).toContain(built.assistedOrderId);
    const funnel = data<{ stages: { label: string; value: number }[] }>(await call(app, 'GET', `/vendor/leads/funnel?month=${istDateOf(new Date()).slice(0, 7)}`, { user: manager }));
    expect(funnel.stages.find((s) => s.label === 'Converted')?.value).toBeGreaterThanOrEqual(1);
    const csv = await call(app, 'GET', `/vendor/leads/export?date=${day()}&format=CSV`, { user: manager });
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.body).toContain('Lead,Score');
    expect((await call(app, 'GET', `/vendor/leads/export?date=${day()}&format=PDF`, { user: manager })).body.startsWith('%PDF-1.4')).toBe(true);
  });

  it('no share consent: the rep never gets the number', async () => {
    const brandId = randomUUID();
    const rep = await newRep(brandId, 'Kiran Raju');
    const f = newFarmer(brandId);
    const [slot] = await slotsOf(f);
    const leadId = await book(f, slot?.startAt ?? '', {}, { routing: true, shareWithBrand: false, recording: false });
    await call(app, 'POST', `/vendor/leads/${leadId}/acknowledge`, { user: rep.userId });
    const res = await call(app, 'POST', `/vendor/leads/${leadId}/calls`, { user: rep.userId });
    expect([res.statusCode, errorOf(res).details?.reason]).toEqual([409, 'NO_CONSENT']);
  });

  it('two farmers racing for the last free slot of one rep: exactly one hold', async () => {
    const brandId = randomUUID();
    await newRep(brandId, 'Ravi Teja');
    const a = newFarmer(brandId);
    const b = newFarmer(brandId);
    const [slot] = await slotsOf(a);
    const body = (f: typeof a) => ({ productId: f.productId, farmId: f.farmId, channel: 'PHONE', language: 'en', startAt: slot?.startAt });
    // Same brand → same single-rep pool; b's product is another product of that brand.
    const [r1, r2] = await Promise.all([call(app, 'POST', '/calls/holds', { user: a.farmer, payload: body(a) }), call(app, 'POST', '/calls/holds', { user: b.farmer, payload: body(b) })]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([201, 409]);
    expect(errorOf(r1.statusCode === 409 ? r1 : r2).details?.reason).toBe('SLOT_UNAVAILABLE');
  });

  it('leave moves open leads to the back-up rep; the week grid shows them', async () => {
    const brandId = randomUUID();
    const rep1 = await newRep(brandId, 'Suresh Babu');
    const rep2 = await newRep(brandId, 'Mahesh Kumar');
    const set = await call(app, 'PUT', `/vendor/reps/${rep1.id}/availability`, {
      user: manager,
      payload: { windows: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start: '00:00', end: '23:30' })), callTypes: ['VOICE'], pinCodes: [], dailyCap: 20, backupRepId: rep2.id },
    });
    expect(data<{ backupRepId: string }>(set).backupRepId).toBe(rep2.id);
    const f = newFarmer(brandId);
    const [slot] = await slotsOf(f);
    const leadId = await book(f, slot?.startAt ?? '', { preferredExpertId: rep1.id });
    expect(data<{ repId: string }>(await call(app, 'GET', `/vendor/leads/${leadId}`, { user: manager })).repId).toBe(rep1.id);

    const field = await call(app, 'POST', `/vendor/reps/${rep1.id}/leave`, { user: rep1.userId, headers: key(), payload: { from: day(), to: day() } });
    expect(field.statusCode).toBe(403);
    const leave = data<{ rerouted: number; needsAttention: number }>(await call(app, 'POST', `/vendor/reps/${rep1.id}/leave`, { user: manager, headers: key(), payload: { from: day(), to: day(), reason: 'Family function' } }));
    expect(leave).toMatchObject({ rerouted: 1, needsAttention: 0 });
    expect(data<{ repId: string }>(await call(app, 'GET', `/vendor/leads/${leadId}`, { user: manager })).repId).toBe(rep2.id);

    const week = data<{ reps: { repId: string; slots: { state: string; label: string | null }[] }[] }>(await call(app, 'GET', `/vendor/reps/availability?weekStart=${day()}`, { user: manager }));
    expect(week.reps.find((r) => r.repId === rep2.id)?.slots.some((s) => s.state === 'BOOKED')).toBe(true);
    expect(week.reps.find((r) => r.repId === rep1.id)?.slots.some((s) => s.state === 'BLOCKED' && s.label === 'Family function')).toBe(true);
    // Field exec sees only their own leads.
    expect(data<{ leadId: string }[]>(await call(app, 'GET', '/vendor/leads?limit=100', { user: rep1.userId })).some((r) => r.leadId === leadId)).toBe(false);
    expect(data<{ leadId: string }[]>(await call(app, 'GET', '/vendor/leads?limit=100', { user: rep2.userId })).some((r) => r.leadId === leadId)).toBe(true);
  });

  it('dispute: one open per lead; FarmX accepts it by hand and the lead closes', async () => {
    const brandId = randomUUID();
    await newRep(brandId, 'Prasad Rao');
    const f = newFarmer(brandId);
    const [slot] = await slotsOf(f);
    const leadId = await book(f, slot?.startAt ?? '');
    const raised = await call(app, 'POST', `/vendor/leads/${leadId}/dispute`, { user: manager, payload: { reasonCode: 'NOT_A_FARMER', note: 'Trader, not a farm' } });
    expect(raised.statusCode).toBe(201);
    const disputeId = data<{ disputeId: string }>(raised).disputeId;
    const dup = await call(app, 'POST', `/vendor/leads/${leadId}/dispute`, { user: manager, payload: { reasonCode: 'DUPLICATE' } });
    expect([dup.statusCode, errorOf(dup).details?.reason]).toEqual([409, 'DISPUTE_OPEN']);
    expect((await call(app, 'POST', `/calls/admin/lead-disputes/${disputeId}/decide`, { user: desk, payload: { decision: 'ACCEPTED' } })).statusCode).toBe(422);
    expect(data<{ status: string }>(await call(app, 'POST', `/calls/admin/lead-disputes/${disputeId}/decide`, { user: desk, payload: { decision: 'ACCEPTED', reason: 'Verified with the farmer registry' } })).status).toBe('ACCEPTED');
    expect(data<{ status: string }>(await call(app, 'GET', `/vendor/leads/${leadId}`, { user: manager })).status).toBe('CLOSED');
    expect((await call(app, 'POST', `/calls/admin/lead-disputes/${disputeId}/decide`, { user: desk, payload: { decision: 'REJECTED', reason: 'Changed my mind later' } })).statusCode).toBe(409);
    expect(data<{ disputeId: string }[]>(await call(app, 'GET', '/vendor/leads/disputes', { user: outsider })).some((d) => d.disputeId === disputeId)).toBe(false);
    const board = data<{ vendorId: string | null }[]>(await call(app, 'GET', '/calls/admin/sla-board', { user: desk }));
    expect(Array.isArray(board)).toBe(true);
  });
});
