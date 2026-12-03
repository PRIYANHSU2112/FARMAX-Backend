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
  outbox,
  reasonOf,
  staff,
  warehouse,
} from './harness.js';

/** D-67 Phase 2: shifts, checklist, pings, accept / decline, Back at depot, route, home, auto-close. */
describe.skipIf(DB_URL === undefined)('logistics-service Phase 2 against Postgres', () => {
  let app: FastifyInstance;
  const W = randomUUID();
  let admin: string;
  const rcpt = () => `r${randomUUID().replaceAll('-', '')}.sig`;

  beforeAll(async () => {
    app = await buildTestApp();
    admin = staff(['drivers.view', 'logistics.settings_manage']);
  });
  afterAll(() => app.close());

  const db = () => app.diContainer.resolve('db');

  /** An eligible vehicle (refrigerated or not). */
  const newVehicle = async (refrigerated = false) => {
    const vehicleId = randomUUID();
    await deliver(app, 'dispatch.vehicle_changed.v1', {
      vehicleId,
      regNo: `AP39T${String(Math.floor(Math.random() * 90_000) + 10_000)}`,
      warehouseId: W,
      carrierId: null,
      vehicleClass: 'LCV',
      refrigerated,
      status: 'ACTIVE',
      version: 0,
    });
    await db().lgxVehicleCompliance.update({
      where: { vehicleId },
      data: { eligible: true, coldEligible: refrigerated },
    });
    return vehicleId;
  };

  /** An app driver with consent, documents OK and a default vehicle. */
  const newDriver = async (
    vehicleId: string,
    o: { consent?: boolean; eligible?: boolean } = {},
  ) => {
    const userId = driverLogin();
    const driverId = randomUUID();
    await deliver(app, 'dispatch.driver_changed.v1', {
      ...driverSnapshot({ driverId, userId, warehouseId: W }),
      defaultVehicleId: vehicleId,
    });
    await db().lgxDriverProfile.update({
      where: { driverId },
      data: {
        eligible: o.eligible ?? true,
        coldEligible: o.eligible ?? true,
        eligibilityReasons: o.eligible === false ? ['DRIVING_LICENCE_EXPIRED'] : [],
        locationConsentVersion: o.consent === false ? null : 1,
      },
    });
    return { userId, driverId };
  };

  const OK_ANSWERS = [
    ...['tyres', 'brakes', 'lights', 'documents', 'cargo_clean'].map((key) => ({ key, ok: true })),
    { key: 'fuel_pct', ok: true, value: 60 },
  ];
  const REEFER_ANSWERS = [
    { key: 'reefer_running', ok: true },
    { key: 'precool_c', ok: true, value: 5 },
    { key: 'door_seals', ok: true },
    { key: 'logger_ready', ok: true },
  ];
  const start = (token: string, vehicleId: string, extra: Record<string, unknown> = {}) =>
    call(app, 'POST', '/driver-app/shifts', token, {
      vehicleId,
      odometerKm: 1000,
      odometerPhotoReceipt: rcpt(),
      answers: OK_ANSWERS,
      lat: 16.75,
      lng: 81.68,
      ...extra,
    });

  it('start: location, consent, eligibility, photo, checklist; then one running shift per driver', async () => {
    const v = await newVehicle();
    const d = await newDriver(v);
    expect(reasonOf(await start(d.userId, v, { lat: undefined, lng: undefined }))).toBe(
      'LOCATION_REQUIRED',
    );
    expect(reasonOf(await start(d.userId, v, { odometerPhotoReceipt: undefined }))).toBe(
      'ODOMETER_PHOTO_REQUIRED',
    );
    expect(reasonOf(await start(d.userId, v, { answers: OK_ANSWERS.slice(1) }))).toBe(
      'CHECKLIST_INCOMPLETE',
    );
    const notReady = await start(d.userId, v, {
      answers: OK_ANSWERS.map((a) => (a.key === 'brakes' ? { ...a, ok: false } : a)),
    });
    expect(reasonOf(notReady)).toBe('VEHICLE_NOT_READY');
    expect(reasonOf(await start(d.userId, randomUUID()))).toBe('VEHICLE_NOT_ALLOWED');

    const sheet = data<{
      checklist: { items: unknown[] };
      consent: { required: boolean };
      odometer: { photoRequired: boolean };
    }>(await call(app, 'GET', '/driver-app/shift/start-sheet', d.userId));
    expect(sheet.checklist.items).toHaveLength(6);
    expect(sheet).toMatchObject({
      consent: { required: false },
      odometer: { photoRequired: true },
    });

    const ok = await start(d.userId, v);
    expect(ok.statusCode, ok.body).toBe(201);
    expect(data(ok)).toMatchObject({
      status: 'OPEN',
      coldBlocked: true,
      coldBlockedReasons: ['NOT_REFRIGERATED'],
    });
    expect(reasonOf(await start(d.userId, v))).toBe('SHIFT_ALREADY_OPEN');
    expect(data(await call(app, 'GET', '/driver-app/shifts/current', d.userId))).toMatchObject({
      status: 'OPEN',
    });
  });

  it('start refused without consent or with expired documents', async () => {
    const v = await newVehicle();
    const noConsent = await newDriver(v, { consent: false });
    expect(reasonOf(await start(noConsent.userId, v))).toBe('CONSENT_REQUIRED');
    const v2 = await newVehicle();
    const expired = await newDriver(v2, { eligible: false });
    const res = await start(expired.userId, v2);
    expect(reasonOf(res)).toBe('DRIVER_INELIGIBLE');
  });

  it('reefer: a failed cold check opens the shift with cold loads blocked', async () => {
    const v = await newVehicle(true);
    const d = await newDriver(v);
    const res = await start(d.userId, v, {
      answers: [
        ...OK_ANSWERS,
        ...REEFER_ANSWERS.map((a) => (a.key === 'door_seals' ? { ...a, ok: false } : a)),
      ],
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(data(res)).toMatchObject({
      coldBlocked: true,
      coldBlockedReasons: ['CHECK_DOOR_SEALS'],
    });
  });

  it("odometer cannot go below the vehicle's last reading", async () => {
    const v = await newVehicle();
    const d = await newDriver(v);
    const first = data<{ shiftId: string }>(await start(d.userId, v, { odometerKm: 5000 }));
    await db().lgxShift.update({
      where: { id: first.shiftId },
      data: { status: 'CLOSED', endOdometerKm: 5120, endedAt: new Date() },
    });
    const low = await start(d.userId, v, { odometerKm: 5100 });
    expect(reasonOf(low)).toBe('ODOMETER_BELOW_LAST');
    expect(low.json<{ error: { details: { lastKm: number } } }>().error.details.lastKm).toBe(5120);
    expect((await start(d.userId, v, { odometerKm: 5120 })).statusCode).toBe(201);
  });

  it('race: 10 concurrent starts by one driver → one shift', async () => {
    const v = await newVehicle();
    const d = await newDriver(v);
    const results = await Promise.all(Array.from({ length: 10 }, () => start(d.userId, v)));
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode !== 201))
      expect(reasonOf(r)).toBe('SHIFT_ALREADY_OPEN');
  });

  it('race: two drivers with the same vehicle → one shift, the other VEHICLE_IN_USE', async () => {
    const v = await newVehicle();
    const a = await newDriver(v);
    const b = await newDriver(v);
    const [ra, rb] = await Promise.all([start(a.userId, v), start(b.userId, v)]);
    expect([ra.statusCode, rb.statusCode].sort()).toEqual([201, 409]);
    expect(reasonOf(ra.statusCode === 409 ? ra : rb)).toBe('VEHICLE_IN_USE');
  });

  it('pings: dropped without a shift; only shift-time points go to warehouse; warehouse down → 503', async () => {
    const v = await newVehicle();
    const d = await newDriver(v);
    const now = Date.now();
    const pt = (msAgo: number) => ({
      lat: 16.8,
      lng: 81.3,
      accuracyM: 8,
      at: new Date(now - msAgo).toISOString(),
    });
    expect(
      data(await call(app, 'POST', '/driver-app/pings', d.userId, { points: [pt(0)] })),
    ).toMatchObject({
      accepted: 0,
      dropped: 1,
    });
    await start(d.userId, v);
    const before = warehouse.pings.length;
    const res = await call(app, 'POST', '/driver-app/pings', d.userId, {
      points: [pt(3_600_000), pt(1000), pt(0)],
    });
    expect(data(res)).toMatchObject({ accepted: 2, dropped: 1, stored: 2 });
    expect(warehouse.pings.slice(before)).toEqual([
      { driverId: d.driverId, points: [pt(1000), pt(0)] },
    ]);
    expect(data(await call(app, 'GET', '/driver-app/shifts/current', d.userId))).toMatchObject({
      lastPosition: { lat: 16.8, lng: 81.3 },
    });
    warehouse.down = true;
    try {
      expect(
        (await call(app, 'POST', '/driver-app/pings', d.userId, { points: [pt(0)] })).statusCode,
      ).toBe(503);
    } finally {
      warehouse.down = false;
    }
  });

  /** A trip of `driverId` through the warehouse snapshot event. */
  const tripOf = async (
    driverId: string,
    vehicleId: string,
    o: { status?: string; assignmentVersion?: number; version?: number; tripId?: string } = {},
  ) => {
    const tripId = o.tripId ?? randomUUID();
    await deliver(app, 'dispatch.trip_changed.v1', {
      tripId,
      tripNo: `TRP-${tripId.slice(0, 6)}`,
      warehouseId: W,
      type: 'STANDARD',
      status: o.status ?? 'PLANNED',
      driverId,
      vehicleId,
      assignmentVersion: o.assignmentVersion ?? 1,
      changes: ['CREATED'],
      shipmentIds: [randomUUID()],
      plannedDepartAt: new Date(Date.now() + 3_600_000).toISOString(),
      departedAt: null,
      completedAt: null,
      version: o.version ?? 1,
    });
    return tripId;
  };

  it('accept / decline: event with the assignment; a reassignment asks again; refused after departure', async () => {
    const v = await newVehicle();
    const d = await newDriver(v);
    const other = await newDriver(await newVehicle());
    const tripId = await tripOf(d.driverId, v);
    expect(
      (await call(app, 'POST', `/driver-app/trips/${tripId}/accept`, other.userId)).statusCode,
    ).toBe(404);
    const acc = await call(app, 'POST', `/driver-app/trips/${tripId}/accept`, d.userId);
    expect(data(acc)).toMatchObject({ driverResponse: 'ACCEPTED', canRespond: true });
    await call(app, 'POST', `/driver-app/trips/${tripId}/accept`, d.userId); // repeat: no second event
    const events = await outbox(app, 'logistics.trip_response.v1', 'tripId', tripId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      driverId: d.driverId,
      assignmentVersion: 1,
      response: 'ACCEPTED',
      reason: null,
    });

    await tripOf(d.driverId, v, { tripId, assignmentVersion: 2, version: 2 });
    const mine = data<{ tripId: string; driverResponse: string | null }[]>(
      await call(app, 'GET', '/driver-app/trips', d.userId),
    );
    expect(mine.find((t) => t.tripId === tripId)?.driverResponse).toBeNull();
    const dec = await call(app, 'POST', `/driver-app/trips/${tripId}/decline`, d.userId, {
      reason: 'Vehicle breakdown',
    });
    expect(data(dec)).toMatchObject({ driverResponse: 'DECLINED' });
    expect((await outbox(app, 'logistics.trip_response.v1', 'tripId', tripId))[0]).toMatchObject({
      assignmentVersion: 2,
      response: 'DECLINED',
      reason: 'Vehicle breakdown',
    });

    await tripOf(d.driverId, v, { tripId, status: 'DEPARTED', assignmentVersion: 2, version: 3 });
    expect(reasonOf(await call(app, 'POST', `/driver-app/trips/${tripId}/accept`, d.userId))).toBe(
      'TRIP_NOT_OPEN',
    );
  });

  it('Back at depot: warehouse completes, or 409 OPEN_STOPS is passed through', async () => {
    const v = await newVehicle();
    const d = await newDriver(v);
    const tripId = await tripOf(d.driverId, v, { status: 'DEPARTED' });
    warehouse.openStops.add(tripId);
    const open = await call(app, 'POST', `/driver-app/trips/${tripId}/back-at-depot`, d.userId, {
      lat: 16.75,
      lng: 81.68,
    });
    expect(open.statusCode).toBe(409);
    expect(reasonOf(open)).toBe('OPEN_STOPS');
    warehouse.openStops.delete(tripId);
    const done = await call(app, 'POST', `/driver-app/trips/${tripId}/back-at-depot`, d.userId, {
      lat: 16.75,
      lng: 81.68,
    });
    expect(data(done)).toMatchObject({ tripId, status: 'COMPLETED' });
  });

  const manifestOf = (tripId: string, status: string): Manifest => ({
    tripId,
    tripNo: 'TRP-1',
    type: 'STANDARD',
    status,
    assignmentVersion: 1,
    driverResponse: null,
    plannedDepartAt: new Date().toISOString(),
    departedAt: null,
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
    stops: [1, 2].map((seq) => ({
      seq,
      shipmentId: randomUUID(),
      shipmentNo: `SHP-${String(seq)}`,
      orderNo: null,
      status: seq === 1 ? 'DELIVERED' : 'DISPATCHED',
      holdActive: false,
      cold: seq === 2,
      attemptNo: 1,
      units: 3,
      weightKg: 10,
      boxes: 2,
      packages: [],
      outForDeliveryAt: null,
      deliveredAt: null,
      customer: { name: 'Sita', farmName: `Farm ${String(seq)}` },
      address: {
        line1: null,
        village: 'Bhimadole',
        mandal: null,
        district: 'Eluru',
        pinCode: null,
        formatted: null,
        lat: 16.8 + seq / 100,
        lng: 81.26,
      },
    })),
  });

  it('route + home from the manifest; home survives a warehouse outage; empty route without a trip', async () => {
    const v = await newVehicle();
    const d = await newDriver(v);
    expect(data(await call(app, 'GET', '/driver-app/route', d.userId))).toMatchObject({
      trip: null,
      stops: [],
    });
    const tripId = await tripOf(d.driverId, v);
    warehouse.manifests.set(tripId, manifestOf(tripId, 'PLANNED'));
    const route = data<{
      progress: { done: number; total: number };
      stops: { done: boolean; etaAt: string | null }[];
      plannedKm: number;
    }>(await call(app, 'GET', '/driver-app/route', d.userId));
    expect(route.progress).toEqual({ done: 1, total: 2 });
    expect(route.stops.map((s) => [s.done, s.etaAt !== null])).toEqual([
      [true, false],
      [false, true],
    ]);
    expect(route.plannedKm).toBeGreaterThan(0);

    const home = data<{
      counters: unknown;
      nextPickup: { shipperCount: number; coldShipperCount: number } | null;
      route: { done: number };
    }>(await call(app, 'GET', '/driver-app/home', d.userId));
    expect(home.counters).toEqual({ toPickUp: 2, inTransit: 1, delivered: 3, failed: 0 });
    expect(home.nextPickup).toMatchObject({ shipperCount: 4, coldShipperCount: 2 });
    expect(home.route).toMatchObject({ done: 1 });
    warehouse.down = true;
    try {
      const degraded = await call(app, 'GET', '/driver-app/home', d.userId);
      expect(degraded.statusCode, degraded.body).toBe(200);
      expect(data(degraded)).toMatchObject({ counters: null, deliveries: [] });
    } finally {
      warehouse.down = false;
    }
  });

  it('auto-close: 14 h without a running trip; flagged with one; closed at 36 h', async () => {
    const shiftAgo = async (hours: number, departed: boolean) => {
      const v = await newVehicle();
      const d = await newDriver(v);
      const s = data<{ shiftId: string }>(await start(d.userId, v));
      await db().lgxShift.update({
        where: { id: s.shiftId },
        data: { startedAt: new Date(Date.now() - hours * 3_600_000) },
      });
      if (departed) await tripOf(d.driverId, v, { status: 'DEPARTED' });
      return s.shiftId;
    };
    const idle = await shiftAgo(15, false);
    const long = await shiftAgo(15, true);
    const tooLong = await shiftAgo(37, true);
    await app.diContainer.resolve('shiftsService').autoClose();
    const rows = await db().lgxShift.findMany({ where: { id: { in: [idle, long, tooLong] } } });
    const byId = new Map(rows.map((r) => [r.id, r] as const));
    expect(byId.get(idle)).toMatchObject({ status: 'AUTO_CLOSED', closeReason: 'AUTO_14H' });
    expect(byId.get(long)).toMatchObject({ status: 'OPEN' });
    expect(byId.get(long)?.longShiftFlaggedAt).not.toBeNull();
    expect(byId.get(tooLong)).toMatchObject({ status: 'AUTO_CLOSED', closeReason: 'AUTO_36H' });
  });

  it('checklist templates: an ACTIVE template replaces the built-in one; panel lists shifts in scope', async () => {
    const code = `IT_${randomUUID().slice(0, 6).toUpperCase()}`;
    const created = await call(app, 'POST', '/admin/logistics/checklist-templates', admin, {
      code,
      name: 'IT base checks',
      appliesTo: 'ALL',
      items: [
        {
          key: 'walkaround',
          label: 'Walk around the vehicle',
          kind: 'CHECK',
          required: true,
          blocking: true,
          coldOnly: false,
        },
      ],
    });
    expect(created.statusCode, created.body).toBe(201);
    const v = await newVehicle();
    const d = await newDriver(v);
    try {
      const sheet = data<{ checklist: { templates: { code: string }[] } }>(
        await call(app, 'GET', '/driver-app/shift/start-sheet', d.userId),
      );
      expect(sheet.checklist.templates[0]?.code).toBe(code);
      expect(
        (await start(d.userId, v, { answers: [{ key: 'walkaround', ok: true }] })).statusCode,
      ).toBe(201);
    } finally {
      const id = data<{ id: string }>(created).id;
      await call(app, 'PATCH', `/admin/logistics/checklist-templates/${id}`, admin, {
        status: 'RETIRED',
        expectedVersion: 0,
        reason: 'Test template retired',
      });
    }
    const list = data<{ driverId: string }[]>(
      await call(app, 'GET', `/logistics/shifts?driverId=${d.driverId}`, admin),
    );
    expect(list.map((s) => s.driverId)).toEqual([d.driverId]);
    const scoped = staff([], { [randomUUID()]: ['drivers.view'] });
    expect(
      data<unknown[]>(await call(app, 'GET', `/logistics/shifts?driverId=${d.driverId}`, scoped)),
    ).toEqual([]);
  });
});
