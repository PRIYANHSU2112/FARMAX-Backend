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
  reasonOf,
  staff,
  warehouse,
} from './harness.js';

/** D-67 Phase 4: delivery stepper, confirm saga (timeout / refusal), request help + LOG override, fail. */
describe.skipIf(DB_URL === undefined)('logistics-service Phase 4 against Postgres', () => {
  let app: FastifyInstance;
  const W = randomUUID();
  let lead: string;
  const rcpt = () => `r${randomUUID().replaceAll('-', '')}.sig`;
  const SHA = 'a'.repeat(64); // harness media stub reports this hash for every upload

  beforeAll(async () => {
    app = await buildTestApp();
    lead = staff(['logistics.exceptions_manage', 'logistics.delivery_override', 'drivers.view']);
  });
  afterAll(() => app.close());
  const db = () => app.diContainer.resolve('db');

  /** A driver on a DEPARTED trip with one stop (cold box with logger, Rx line). */
  const setup = async (o: { holdActive?: boolean } = {}) => {
    const userId = driverLogin();
    const driverId = randomUUID();
    await deliver(
      app,
      'dispatch.driver_changed.v1',
      driverSnapshot({ driverId, userId, warehouseId: W }),
    );
    const shipmentId = randomUUID();
    const tripId = randomUUID();
    await deliver(app, 'dispatch.trip_changed.v1', {
      tripId,
      tripNo: `TRP-${tripId.slice(0, 6)}`,
      warehouseId: W,
      type: 'STANDARD',
      status: 'DEPARTED',
      driverId,
      vehicleId: randomUUID(),
      assignmentVersion: 1,
      changes: ['STATUS'],
      shipmentIds: [shipmentId],
      plannedDepartAt: null,
      departedAt: new Date().toISOString(),
      completedAt: null,
      version: 1,
    });
    const packageId = randomUUID();
    warehouse.stops.set(shipmentId, {
      status: 'DISPATCHED',
      attempt: 1,
      verified: false,
      mode: 'ok',
      deliveries: [],
      detail: {
        shipmentId,
        shipmentNo: `SHP-${shipmentId.slice(0, 6)}`,
        orderNo: null,
        status: 'DISPATCHED',
        holdActive: o.holdActive ?? false,
        cold: true,
        attemptNo: 1,
        units: 12,
        weightKg: 10,
        boxes: 1,
        packages: [
          {
            packageId,
            boxNo: 1,
            packageType: 'BOX',
            shipperTag: 'SHPR-1',
            loggerSerial: 'LG-1',
            sealNo: 'S-1',
            coolantCount: 2,
            tempRange: { minC: 2, maxC: 8 },
          },
        ],
        outForDeliveryAt: null,
        deliveredAt: null,
        customer: { name: 'Sita', farmName: 'Devi Farms' },
        address: {
          line1: null,
          village: 'Bhimadole',
          mandal: null,
          district: 'Eluru',
          pinCode: null,
          formatted: null,
          lat: 16.8,
          lng: 81.26,
        },
        tripId,
        tripNo: `TRP-${tripId.slice(0, 6)}`,
        receiver: { name: 'Sita Devi', farmName: 'Devi Farms', phone: null },
        lines: [
          {
            lineNo: 1,
            variantId: randomUUID(),
            name: 'Vaccine',
            packLabel: '1000 doses',
            imageUrl: null,
            qty: 12,
            rxRequired: true,
            temperatureClass: 'CC_REF',
            lots: [],
          },
        ],
        otp: null,
      },
    });
    const url = `/driver-app/stops/${shipmentId}`;
    return { userId, driverId, shipmentId, tripId, packageId, url };
  };
  type S = Awaited<ReturnType<typeof setup>>;

  /** Start → arrive → code → seals → 2 photos → lines → cold check. */
  const toReady = async (s: S, help = false) => {
    expect((await call(app, 'POST', `${s.url}/start`, s.userId, {})).statusCode).toBe(200);
    await call(app, 'POST', `${s.url}/arrive`, s.userId, { lat: 16.801, lng: 81.261 });
    if (help)
      await call(app, 'POST', `${s.url}/handover/request-override`, s.userId, {
        reason: 'NO_PHONE',
      });
    else
      expect(
        (await call(app, 'POST', `${s.url}/otp/verify`, s.userId, { otp: '123456' })).statusCode,
      ).toBe(200);
    await call(app, 'PUT', `${s.url}/handover/seals`, s.userId, {
      packages: [{ packageId: s.packageId, result: 'OK' }],
      noDamageLeakShortage: true,
    });
    for (const slot of ['gate', 'goods'])
      await call(app, 'PUT', `${s.url}/handover/photos/${slot}`, s.userId, {
        receipt: rcpt(),
        sha256: SHA,
        capturedAt: new Date().toISOString(),
      });
    await call(app, 'PUT', `${s.url}/handover/lines`, s.userId, {
      lines: [{ lineNo: 1, delivered: 12, short: 0, damaged: 0, refused: 0 }],
      rxConfirmedLineNos: [1],
    });
    await call(app, 'PUT', `${s.url}/handover/temperature`, s.userId, {
      readings: [
        {
          packageId: s.packageId,
          loggerSerial: 'LG-1',
          currentC: 5,
          minC: 3.5,
          maxC: 6.9,
          readAt: new Date().toISOString(),
          source: 'MANUAL',
        },
      ],
    });
  };
  const confirm = (s: S, deviceTime?: string, capturedAt = new Date().toISOString()) =>
    call(
      app,
      'POST',
      `${s.url}/handover/confirm`,
      s.userId,
      { receiverName: 'Sita Devi', capturedAt },
      deviceTime === undefined ? {} : { 'x-device-time': deviceTime },
    );

  it('happy path: code (wrong → 422), steps with their checks, confirm corrects the phone clock, repeat is harmless', async () => {
    const s = await setup();
    expect((await call(app, 'GET', `${s.url}/contact`, s.userId)).statusCode).toBe(403);
    await call(app, 'POST', `${s.url}/start`, s.userId, {});
    expect(data(await call(app, 'GET', `${s.url}/contact`, s.userId))).toMatchObject({
      phone: '+919999911111',
    });
    const detail = data<{ receiver: { phoneMasked: string }; payment: { prepaid: boolean } }>(
      await call(app, 'GET', s.url, s.userId),
    );
    expect(detail.receiver.phoneMasked).toBe('+9199•••••111');
    expect(detail.payment.prepaid).toBe(true);
    const wrong = await call(app, 'POST', `${s.url}/otp/verify`, s.userId, { otp: '000000' });
    expect(wrong.statusCode).toBe(422);
    expect(reasonOf(wrong)).toBe('OTP_INVALID');
    await call(app, 'POST', `${s.url}/otp/verify`, s.userId, { otp: '123456' });
    expect(reasonOf(await call(app, 'POST', `${s.url}/otp/resend`, s.userId, {}))).toBe(
      'ALREADY_VERIFIED',
    );
    const mismatch = await call(app, 'PUT', `${s.url}/handover/photos/gate`, s.userId, {
      receipt: rcpt(),
      sha256: 'b'.repeat(64),
      capturedAt: new Date().toISOString(),
    });
    expect(reasonOf(mismatch)).toBe('EVIDENCE_HASH_MISMATCH');
    expect(
      reasonOf(
        await call(app, 'PUT', `${s.url}/handover/lines`, s.userId, {
          lines: [{ lineNo: 1, delivered: 10, short: 0, damaged: 0, refused: 0 }],
          rxConfirmedLineNos: [1],
        }),
      ),
    ).toBe('LINES_MISMATCH');
    expect(
      reasonOf(
        await call(app, 'PUT', `${s.url}/handover/lines`, s.userId, {
          lines: [{ lineNo: 1, delivered: 12, short: 0, damaged: 0, refused: 0 }],
          rxConfirmedLineNos: [],
        }),
      ),
    ).toBe('RX_NOT_CONFIRMED');
    expect(reasonOf(await confirm(s))).toBe('HANDOVER_INCOMPLETE');
    await toReady({ ...s }, false).catch(() => undefined);
    const summary = data<{ canConfirm: boolean }>(
      await call(app, 'GET', `${s.url}/handover`, s.userId),
    );
    expect(summary.canConfirm).toBe(true);

    // Phone clock 10 minutes slow: captured now by its own (slow) clock.
    const now = Date.now();
    const slow = (ms: number) => new Date(ms - 600_000).toISOString();
    const res = await confirm(s, slow(now), slow(now));
    expect(res.statusCode, res.body).toBe(200);
    const v = data<{ status: string; occurredAt: string; timeSource: string }>(res);
    expect(v).toMatchObject({ status: 'DELIVERED', timeSource: 'DEVICE' });
    expect(Math.abs(Date.parse(v.occurredAt) - now)).toBeLessThan(3_000);
    expect(warehouse.stops.get(s.shipmentId)?.deliveries).toHaveLength(1);
    expect(warehouse.stops.get(s.shipmentId)?.deliveries[0]).toMatchObject({
      receivedLines: [{ lineNo: 1, qty: 12 }],
      tempStatus: 'COMPLIANT',
    });
    expect((await confirm(s)).statusCode).toBe(200);
    expect(warehouse.stops.get(s.shipmentId)?.deliveries).toHaveLength(1);
  });

  it('timeout → 202 CONFIRMING, the sync job delivers later (same sourceRef)', async () => {
    const s = await setup();
    await toReady(s);
    const f = warehouse.stops.get(s.shipmentId);
    if (f !== undefined) f.mode = 'transient';
    const res = await confirm(s);
    expect(res.statusCode).toBe(202);
    expect(data(res)).toMatchObject({ status: 'CONFIRMING', warehouseSync: 'PENDING' });
    if (f !== undefined) f.mode = 'ok';
    await db().lgxStopVisit.updateMany({
      where: { shipmentId: s.shipmentId },
      data: { nextSyncAt: new Date(Date.now() - 1000) },
    });
    await app.diContainer.resolve('visitsService').syncDue();
    const v = await db().lgxStopVisit.findFirstOrThrow({ where: { shipmentId: s.shipmentId } });
    expect(v.status).toBe('DELIVERED');
    expect(f?.deliveries.map((d) => d.sourceRef)).toEqual([v.id]);
  });

  it('refusal after handover → SYNC_REJECTED + exception; LOG override-deliver → DELIVERED', async () => {
    const s = await setup();
    await toReady(s);
    const f = warehouse.stops.get(s.shipmentId);
    if (f !== undefined) f.mode = 'reject';
    expect(data(await confirm(s))).toMatchObject({
      status: 'SYNC_REJECTED',
      warehouseSync: 'REJECTED',
    });
    const visit = await db().lgxStopVisit.findFirstOrThrow({ where: { shipmentId: s.shipmentId } });
    expect(
      await db().lgxException.count({
        where: { type: 'DELIVERY_SYNC_REJECTED', refId: visit.id, status: 'OPEN' },
      }),
    ).toBe(1);
    const queue = data<{ visitId: string }[]>(
      await call(app, 'GET', '/admin/logistics/visits', lead),
    );
    expect(queue.some((q) => q.visitId === visit.id)).toBe(true);
    const scoped = staff([], {
      [W]: ['logistics.exceptions_manage', 'logistics.delivery_override'],
    });
    expect(
      (
        await call(app, 'POST', `/logistics/stops/${s.shipmentId}/override-deliver`, scoped, {
          reason: 'Farmer confirmed on the phone',
        })
      ).statusCode,
    ).toBe(403);
    const ok = await call(app, 'POST', `/logistics/stops/${s.shipmentId}/override-deliver`, lead, {
      reason: 'Farmer confirmed on the phone',
    });
    expect(data(ok)).toMatchObject({ status: 'DELIVERED' });
    expect(
      await db().lgxException.count({ where: { refId: visit.id, status: { not: 'RESOLVED' } } }),
    ).toBe(0);
    const evidence = data<{ photos: { url: string | null }[] }>(
      await call(app, 'GET', `/admin/logistics/visits/${visit.id}`, lead),
    );
    expect(evidence.photos).toHaveLength(2);
  });

  it('request help: the steps go on without the code; confirm waits for LOG (OTP_OVERRIDE_REQUESTED)', async () => {
    const s = await setup();
    await toReady(s, true);
    const res = await confirm(s);
    expect(data(res)).toMatchObject({ status: 'OVERRIDE_PENDING' });
    const visit = await db().lgxStopVisit.findFirstOrThrow({ where: { shipmentId: s.shipmentId } });
    expect(
      await db().lgxException.count({ where: { type: 'OTP_OVERRIDE_REQUESTED', refId: visit.id } }),
    ).toBe(1);
    expect(warehouse.stops.get(s.shipmentId)?.deliveries).toHaveLength(0);
    await call(app, 'POST', `/logistics/stops/${s.shipmentId}/override-deliver`, lead, {
      reason: 'Dispatcher spoke to the farmer',
    });
    expect((await db().lgxStopVisit.findUniqueOrThrow({ where: { id: visit.id } })).status).toBe(
      'DELIVERED',
    );
  });

  it('cannot deliver: reason rules (contact attempts, photo), then FAILED in warehouse', async () => {
    const s = await setup();
    await call(app, 'POST', `${s.url}/start`, s.userId, {});
    const reasons = data<{ code: string }[]>(
      await call(app, 'GET', '/driver-app/failure-reasons', s.userId),
    );
    expect(reasons.map((r) => r.code)).toContain('CUS-01');
    expect(reasons.map((r) => r.code)).not.toContain('OTH-99');
    expect(
      reasonOf(await call(app, 'POST', `${s.url}/fail`, s.userId, { reasonCode: 'CUS-01' })),
    ).toBe('PHOTO_REQUIRED');
    expect(
      reasonOf(
        await call(app, 'POST', `${s.url}/fail`, s.userId, {
          reasonCode: 'CUS-01',
          photoReceipts: [rcpt()],
        }),
      ),
    ).toBe('CONTACT_ATTEMPTS_REQUIRED');
    for (let i = 0; i < 2; i += 1)
      await call(app, 'POST', `${s.url}/contact-attempts`, s.userId, {
        channel: 'CALL',
        outcome: 'NO_ANSWER',
      });
    const res = await call(app, 'POST', `${s.url}/fail`, s.userId, {
      reasonCode: 'CUS-01',
      photoReceipts: [rcpt()],
      note: 'Gate locked',
    });
    expect(data(res)).toMatchObject({ status: 'FAILED', proposedAction: 'REATTEMPT' });
    expect(warehouse.stops.get(s.shipmentId)?.status).toBe('DELIVERY_FAILED');
  });

  it('on hold: confirm is refused before anything is stored', async () => {
    const s = await setup({ holdActive: true });
    await toReady(s);
    const res = await confirm(s);
    expect(res.statusCode).toBe(423);
    expect(
      (await db().lgxStopVisit.findFirstOrThrow({ where: { shipmentId: s.shipmentId } })).status,
    ).toBe('VERIFIED');
  });

  it('race: 10 concurrent confirms → one visit DELIVERED, warehouse sees one sourceRef', async () => {
    const s = await setup();
    await toReady(s);
    const results = await Promise.all(Array.from({ length: 10 }, () => confirm(s)));
    expect(
      results.every((r) => r.statusCode === 200 || r.statusCode === 202 || r.statusCode === 409),
    ).toBe(true);
    const v = await db().lgxStopVisit.findFirstOrThrow({ where: { shipmentId: s.shipmentId } });
    expect(v.status).toBe('DELIVERED');
    expect(new Set(warehouse.stops.get(s.shipmentId)?.deliveries.map((d) => d.sourceRef))).toEqual(
      new Set([v.id]),
    );
  });
});
