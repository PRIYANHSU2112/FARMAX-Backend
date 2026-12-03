import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Manifest } from '../../src/adapters/warehouse-client.js';
import {
  DB_URL,
  buildTestApp,
  call,
  data,
  deliver,
  driverLogin,
  driverSnapshot,
  reasonOf,
  warehouse,
} from './harness.js';

/** D-67 Phase 5: End Shift sheet, return scans, end shift (open stops, odometer), deferred trip completion. */
describe.skipIf(DB_URL === undefined)('logistics-service Phase 5 against Postgres', () => {
  let app: FastifyInstance;
  const W = randomUUID();
  const rcpt = () => `r${randomUUID().replaceAll('-', '')}.sig`;
  const SHEET = '/driver-app/shifts/current/end-sheet';
  const END = '/driver-app/shifts/current/end';
  const SCAN = '/driver-app/shifts/current/returns/scan';
  const body = (o: Record<string, unknown> = {}) => ({
    odometerKm: 1125,
    odometerPhotoReceipt: rcpt(),
    coolantReturned: 4,
    lat: 16.75,
    lng: 81.68,
    ...o,
  });

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(() => app.close());
  const db = () => app.diContainer.resolve('db');

  /** An eligible app driver with a running shift that started at odometer 1000. */
  const onShift = async () => {
    const vehicleId = randomUUID();
    await deliver(app, 'dispatch.vehicle_changed.v1', {
      vehicleId,
      regNo: `AP39E${String(Math.floor(Math.random() * 90_000) + 10_000)}`,
      warehouseId: W,
      carrierId: null,
      vehicleClass: 'LCV',
      refrigerated: false,
      status: 'ACTIVE',
      version: 0,
    });
    await db().lgxVehicleCompliance.update({ where: { vehicleId }, data: { eligible: true } });
    const userId = driverLogin();
    const driverId = randomUUID();
    await deliver(app, 'dispatch.driver_changed.v1', {
      ...driverSnapshot({ driverId, userId, warehouseId: W }),
      defaultVehicleId: vehicleId,
    });
    await db().lgxDriverProfile.update({
      where: { driverId },
      data: {
        eligible: true,
        coldEligible: true,
        eligibilityReasons: [],
        locationConsentVersion: 1,
      },
    });
    const started = await call(app, 'POST', '/driver-app/shifts', userId, {
      vehicleId,
      odometerKm: 1000,
      odometerPhotoReceipt: rcpt(),
      answers: [
        ...['tyres', 'brakes', 'lights', 'documents', 'cargo_clean'].map((key) => ({
          key,
          ok: true,
        })),
        { key: 'fuel_pct', ok: true, value: 60 },
      ],
      lat: 16.75,
      lng: 81.68,
    });
    expect(started.statusCode, started.body).toBe(201);
    return { userId, driverId, vehicleId };
  };

  /** A DEPARTED trip: stop 1 delivered, stop 2 not started, stop 3 out for delivery. */
  const departed = async (driverId: string, vehicleId: string) => {
    const tripId = randomUUID();
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const event = {
      tripId,
      tripNo: `TRP-${tripId.slice(0, 6)}`,
      warehouseId: W,
      type: 'STANDARD',
      status: 'DEPARTED',
      driverId,
      vehicleId,
      assignmentVersion: 1,
      changes: ['STATUS'],
      shipmentIds: ids,
      plannedDepartAt: null,
      departedAt: new Date().toISOString(),
      completedAt: null,
      version: 1,
    };
    await deliver(app, 'dispatch.trip_changed.v1', event);
    const statuses = ['DELIVERED', 'DISPATCHED', 'OUT_FOR_DELIVERY'];
    const manifest: Manifest = {
      tripId,
      tripNo: event.tripNo,
      type: 'STANDARD',
      status: 'DEPARTED',
      assignmentVersion: 1,
      driverResponse: 'ACCEPTED',
      plannedDepartAt: null,
      departedAt: event.departedAt,
      etaAt: null,
      completedAt: null,
      warehouse: {
        id: W,
        code: 'TNK',
        name: 'Tanuku Depot',
        city: 'Tanuku',
        district: 'West Godavari',
        lat: 16.75,
        lng: 81.68,
      },
      vehicle: null,
      lastPosition: null,
      stops: ids.map((shipmentId, i) => ({
        seq: i + 1,
        shipmentId,
        shipmentNo: `SHP-${String(i + 1)}`,
        orderNo: null,
        status: statuses[i] ?? 'DISPATCHED',
        holdActive: false,
        cold: false,
        attemptNo: 1,
        units: 3,
        weightKg: 10,
        boxes: 1,
        packages: [],
        outForDeliveryAt: null,
        deliveredAt: null,
        customer: { name: 'Sita', farmName: `Farm ${String(i + 1)}` },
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
      })),
    };
    warehouse.manifests.set(tripId, manifest);
    return { tripId, ids, event };
  };

  /** A visit row in a given state (the stepper itself is covered in Phase 4). */
  const visit = (driverId: string, tripId: string, shipmentId: string, status: string) =>
    db().lgxStopVisit.create({
      data: {
        tripId,
        shipmentId,
        attemptNo: 1,
        driverId,
        warehouseId: W,
        status: status as never,
        warehouseSync: status === 'CONFIRMING' ? 'PENDING' : null,
        nextSyncAt: status === 'CONFIRMING' ? new Date(Date.now() + 3_600_000) : null,
      },
    });

  it('sheet → open stops block; syncing / help-requested stops count as done; odometer; completion deferred then retried; unreturned assets flagged', async () => {
    const { userId, driverId, vehicleId } = await onShift();
    const { tripId, ids, event } = await departed(driverId, vehicleId);
    const [, s2 = '', s3 = ''] = ids;
    await visit(driverId, tripId, s3, 'CONFIRMING');
    const tag = tripId.slice(0, 6).toUpperCase();
    warehouse.assets.set(tripId, [
      { assetId: randomUUID(), tag: `SHPR-${tag}`, kind: 'SHIPPER', status: 'ISSUED' },
      { assetId: randomUUID(), tag: `LGR-${tag}`, kind: 'LOGGER', status: 'ISSUED' },
    ]);

    const sheet = data<{ trips: unknown[] }>(await call(app, 'GET', SHEET, userId));
    expect(sheet).toMatchObject({
      odometer: { startKm: 1000, photoRequired: true },
      assets: { issued: 2, returned: 0 },
      canEnd: false,
    });
    expect(sheet.trips).toEqual([
      expect.objectContaining({ tripId, delivered: 0, pendingSync: 1, openStops: ['SHP-2'] }),
    ]);
    const blocked = await call(app, 'POST', END, userId, body());
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({
      error: { details: { reason: 'OPEN_STOPS', shipmentNos: ['SHP-2'] } },
    });

    // Stop 2: the driver asked for help (LOG takes over), so it no longer blocks.
    await visit(driverId, tripId, s2, 'AWAITING_OVERRIDE');
    expect(data<{ canEnd: boolean }>(await call(app, 'GET', SHEET, userId)).canEnd).toBe(true);

    // The shipper comes back; the logger does not.
    expect(
      data<{ status: string }>(await call(app, 'POST', SCAN, userId, { code: `shpr-${tag}` }))
        .status,
    ).toBe('RETURNED');
    expect(reasonOf(await call(app, 'POST', SCAN, userId, { code: `SHPR-${tag}` }))).toBe(
      'ALREADY_RETURNED',
    );
    expect(reasonOf(await call(app, 'POST', SCAN, userId, { code: 'NOPE-0000' }))).toBe(
      'UNKNOWN_ASSET',
    );

    expect(reasonOf(await call(app, 'POST', END, userId, body({ odometerKm: 999 })))).toBe(
      'ODOMETER_BELOW_START',
    );
    expect(
      reasonOf(await call(app, 'POST', END, userId, { odometerKm: 1125, lat: 16.75, lng: 81.68 })),
    ).toBe('ODOMETER_PHOTO_REQUIRED');

    // Warehouse still has stops 2 and 3 open: the shift ends, the trip completion waits.
    warehouse.openStops.add(tripId);
    const ended = await call(app, 'POST', END, userId, body(), { 'idempotency-key': randomUUID() });
    expect(ended.statusCode, ended.body).toBe(200);
    expect(data(ended)).toMatchObject({
      shift: { status: 'CLOSED' },
      tripCompletion: 'PENDING',
      unreturnedAssets: 1,
    });
    const shift = await db().lgxShift.findFirstOrThrow({ where: { driverId } });
    expect(shift).toMatchObject({ status: 'CLOSED', closeReason: 'DRIVER', endOdometerKm: 1125 });
    expect(
      await db().lgxAuditLog.count({ where: { action: 'shift.ended', targetId: shift.id } }),
    ).toBe(1);
    expect(
      (await db().lgxTripView.findUniqueOrThrow({ where: { tripId } })).completionRequestedAt,
    ).not.toBeNull();
    const flagged = await db().lgxException.findMany({
      where: { type: 'ASSET_UNRETURNED', refId: tripId },
    });
    expect(flagged.map((x) => x.details)).toEqual([{ tags: [`LGR-${tag}`] }]);
    expect(reasonOf(await call(app, 'POST', END, userId, body()))).toBe('NO_OPEN_SHIFT');
    expect(reasonOf(await call(app, 'GET', SHEET, userId))).toBe('NO_OPEN_SHIFT');

    // The sync job retries: nothing while warehouse stops are open, then the trip completes.
    const closing = app.diContainer.resolve('closingService');
    await closing.retryCompletions();
    expect(warehouse.completed).not.toContain(tripId);
    warehouse.openStops.delete(tripId);
    await closing.retryCompletions();
    expect(warehouse.completed).toContain(tripId);
    // Warehouse's COMPLETED event clears the request, so the job stops retrying it.
    await deliver(app, 'dispatch.trip_changed.v1', {
      ...event,
      status: 'COMPLETED',
      completedAt: new Date().toISOString(),
      version: 2,
    });
    expect(
      (await db().lgxTripView.findUniqueOrThrow({ where: { tripId } })).completionRequestedAt,
    ).toBeNull();
  });

  it('end shift x10 at once: one closes it, the rest get NO_OPEN_SHIFT; no running trip → no completion', async () => {
    const { userId, driverId } = await onShift();
    const res = await Promise.all(
      Array.from({ length: 10 }, () => call(app, 'POST', END, userId, body())),
    );
    expect(res.filter((r) => r.statusCode === 200).map((r) => data(r))).toEqual([
      expect.objectContaining({ tripCompletion: 'NONE', unreturnedAssets: 0 }),
    ]);
    expect(res.filter((r) => reasonOf(r) === 'NO_OPEN_SHIFT')).toHaveLength(9);
    const shifts = await db().lgxShift.findMany({ where: { driverId } });
    expect(shifts.map((s) => s.status)).toEqual(['CLOSED']);
    expect(
      await db().lgxAuditLog.count({ where: { action: 'shift.ended', targetId: shifts[0]?.id } }),
    ).toBe(1);
  });
});
