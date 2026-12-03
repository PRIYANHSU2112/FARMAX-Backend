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

/** D-67 Phase 3: pickup custody (scan, condition, readings, issues, submit), supervisor, exceptions. */
describe.skipIf(DB_URL === undefined)('logistics-service Phase 3 against Postgres', () => {
  let app: FastifyInstance;
  const W = randomUUID();
  let supervisor: string;
  let lead: string;
  const rcpt = () => `r${randomUUID().replaceAll('-', '')}.sig`;

  beforeAll(async () => {
    app = await buildTestApp();
    supervisor = staff([], {
      [W]: [
        'logistics.custody_ack',
        'logistics.exceptions_manage',
        'drivers.view',
        'warehouse.view',
      ],
    });
    lead = staff(['logistics.exceptions_manage', 'logistics.custody_ack', 'drivers.view']);
  });
  afterAll(() => app.close());

  const db = () => app.diContainer.resolve('db');

  /** Driver + vehicle + PLANNED trip + manifest (cold box with logger, ambient box, held box) + open shift. */
  const setup = async (o: { refrigerated?: boolean; coldOk?: boolean } = {}) => {
    const vehicleId = randomUUID();
    await deliver(app, 'dispatch.vehicle_changed.v1', {
      vehicleId,
      regNo: `AP39C${String(Math.floor(Math.random() * 90_000) + 10_000)}`,
      warehouseId: W,
      carrierId: null,
      vehicleClass: 'LCV',
      refrigerated: o.refrigerated ?? true,
      status: 'ACTIVE',
      version: 0,
    });
    await db().lgxVehicleCompliance.update({
      where: { vehicleId },
      data: { eligible: true, coldEligible: o.coldOk ?? true },
    });
    const userId = driverLogin();
    const driverId = randomUUID();
    await deliver(app, 'dispatch.driver_changed.v1', {
      ...driverSnapshot({ driverId, userId, warehouseId: W }),
      defaultVehicleId: vehicleId,
    });
    await db().lgxDriverProfile.update({
      where: { driverId },
      data: { eligible: true, coldEligible: o.coldOk ?? true, locationConsentVersion: 1 },
    });
    const tripId = randomUUID();
    await deliver(app, 'dispatch.trip_changed.v1', {
      tripId,
      tripNo: `TRP-${tripId.slice(0, 6)}`,
      warehouseId: W,
      type: 'STANDARD',
      status: 'PLANNED',
      driverId,
      vehicleId,
      assignmentVersion: 1,
      changes: ['CREATED'],
      shipmentIds: [randomUUID()],
      plannedDepartAt: new Date(Date.now() + 3_600_000).toISOString(),
      departedAt: null,
      completedAt: null,
      version: 1,
    });
    const tag = randomUUID().slice(0, 6).toUpperCase();
    const pkg = (boxNo: number, extra: Partial<Manifest['stops'][number]['packages'][number]>) => ({
      packageId: randomUUID(),
      boxNo,
      packageType: 'BOX',
      shipperTag: null,
      loggerSerial: null,
      sealNo: null,
      coolantCount: 0,
      tempRange: { minC: null, maxC: null },
      ...extra,
    });
    const stop = (
      seq: number,
      no: string,
      cold: boolean,
      holdActive: boolean,
      packages: Manifest['stops'][number]['packages'],
    ) => ({
      seq,
      shipmentId: randomUUID(),
      shipmentNo: no,
      orderNo: null,
      status: 'READY_TO_DISPATCH',
      holdActive,
      cold,
      attemptNo: 1,
      units: 1,
      weightKg: 1,
      boxes: packages.length,
      packages,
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
    });
    const coldBox = pkg(1, {
      shipperTag: `SHPR-${tag}`,
      loggerSerial: `LG-${tag}`,
      sealNo: 'S-1',
      tempRange: { minC: 2, maxC: 8 },
    });
    const ambientBox = pkg(1, {});
    const heldBox = pkg(1, {});
    const m: Manifest = {
      tripId,
      tripNo: `TRP-${tripId.slice(0, 6)}`,
      type: 'STANDARD',
      status: 'PLANNED',
      assignmentVersion: 1,
      driverResponse: null,
      plannedDepartAt: null,
      departedAt: null,
      etaAt: null,
      completedAt: null,
      warehouse: {
        id: W,
        code: 'TNK',
        name: 'Tanuku Depot',
        city: null,
        district: null,
        lat: 16.75,
        lng: 81.68,
      },
      vehicle: { id: vehicleId, regNo: 'AP39', vehicleClass: 'LCV', refrigerated: true },
      lastPosition: null,
      stops: [
        stop(1, `SHP-C${tag}`, true, false, [coldBox]),
        stop(2, `SHP-A${tag}`, false, false, [ambientBox]),
        stop(3, `SHP-H${tag}`, false, true, [heldBox]),
      ],
    };
    warehouse.manifests.set(tripId, m);
    const shift = await call(app, 'POST', '/driver-app/shifts', userId, {
      vehicleId,
      odometerKm: 100,
      odometerPhotoReceipt: rcpt(),
      answers: [
        ...['tyres', 'brakes', 'lights', 'documents', 'cargo_clean'].map((key) => ({
          key,
          ok: true,
        })),
        { key: 'fuel_pct', ok: true, value: 60 },
        ...((o.refrigerated ?? true)
          ? [
              { key: 'reefer_running', ok: true },
              { key: 'precool_c', ok: true, value: 5 },
              { key: 'door_seals', ok: true },
              { key: 'logger_ready', ok: true },
            ]
          : []),
      ],
      lat: 16.75,
      lng: 81.68,
    });
    expect(shift.statusCode, shift.body).toBe(201);
    return {
      userId,
      driverId,
      vehicleId,
      tripId,
      coldBox,
      ambientBox,
      coldLabel: `SHP-C${tag}-1`,
      ambientLabel: `SHP-A${tag}-1`,
      heldLabel: `SHP-H${tag}-1`,
      tag,
    };
  };

  const base = (tripId: string) => `/driver-app/trips/${tripId}/custody`;
  const ALL_OK = ['packaging_intact', 'seals_intact', 'no_leaks', 'labels_readable'].map((key) => ({
    key,
    ok: true,
  }));
  const reading = (s: Awaited<ReturnType<typeof setup>>, currentC: number, minutesAgo = 1) => ({
    packageId: s.coldBox.packageId,
    loggerSerial: s.coldBox.loggerSerial,
    currentC,
    minC: null,
    maxC: null,
    loggerStarted: true,
    readAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    source: 'MANUAL',
  });
  const ready = async (s: Awaited<ReturnType<typeof setup>>) => {
    expect(
      (await call(app, 'POST', `${base(s.tripId)}/scans`, s.userId, { code: s.coldBox.shipperTag }))
        .statusCode,
    ).toBe(200);
    expect(
      (await call(app, 'POST', `${base(s.tripId)}/scans`, s.userId, { code: s.ambientLabel }))
        .statusCode,
    ).toBe(200);
    await call(app, 'PUT', `${base(s.tripId)}/condition`, s.userId, { checks: ALL_OK });
    const r = await call(app, 'POST', `${base(s.tripId)}/readings`, s.userId, reading(s, 4.5));
    expect(data(r)).toMatchObject({ status: 'COMPLIANT' });
  };
  const submit = (s: Awaited<ReturnType<typeof setup>>) =>
    call(app, 'POST', `${base(s.tripId)}/submit`, s.userId, {
      mileageStartKm: 101,
      lat: 16.75,
      lng: 81.68,
    });

  it('stepper: scans (unknown, held, repeat), condition, readings, then submit; decline is refused after it', async () => {
    const s = await setup();
    const start = data<{ status: string; step: string; expectedCount: number }>(
      await call(app, 'GET', base(s.tripId), s.userId),
    );
    expect(start).toMatchObject({ status: 'NOT_STARTED', step: 'SCAN', expectedCount: 2 });
    expect(
      reasonOf(
        await call(app, 'POST', `${base(s.tripId)}/scans`, s.userId, { code: 'SHP-NOPE-1' }),
      ),
    ).toBe('UNKNOWN_SHIPPER');
    expect(
      reasonOf(await call(app, 'POST', `${base(s.tripId)}/scans`, s.userId, { code: s.heldLabel })),
    ).toBe('SHIPMENT_ON_HOLD');
    const first = await call(app, 'POST', `${base(s.tripId)}/scans`, s.userId, {
      code: s.coldLabel.toLowerCase().replace(/-1$/, '/1'),
    });
    expect(data(first)).toMatchObject({ status: 'DRAFT', scannedCount: 1, step: 'SCAN' });
    expect(
      reasonOf(
        await call(app, 'POST', `${base(s.tripId)}/scans`, s.userId, {
          code: s.coldBox.shipperTag,
        }),
      ),
    ).toBe('ALREADY_SCANNED');
    expect(reasonOf(await submit(s))).toBe('SCANS_INCOMPLETE');
    await call(app, 'POST', `${base(s.tripId)}/scans`, s.userId, { code: s.ambientLabel });
    expect(
      reasonOf(
        await call(app, 'PUT', `${base(s.tripId)}/condition`, s.userId, {
          checks: [{ key: 'nope', ok: true }],
        }),
      ),
    ).toBe('UNKNOWN_CHECK');
    const cond = await call(app, 'PUT', `${base(s.tripId)}/condition`, s.userId, {
      checks: ALL_OK,
    });
    expect(data(cond)).toMatchObject({ step: 'TEMPERATURE' });
    expect(reasonOf(await submit(s))).toBe('READINGS_INCOMPLETE');
    expect(
      reasonOf(
        await call(app, 'POST', `${base(s.tripId)}/readings`, s.userId, {
          ...reading(s, 4),
          loggerSerial: 'LG-OTHER',
        }),
      ),
    ).toBe('LOGGER_MISMATCH');
    await call(app, 'POST', `${base(s.tripId)}/readings`, s.userId, reading(s, 4.2));
    expect(data(await call(app, 'GET', base(s.tripId), s.userId))).toMatchObject({
      step: 'ACCEPT',
    });
    const sub = await submit(s);
    expect(sub.statusCode, sub.body).toBe(200);
    expect(data(sub)).toMatchObject({ status: 'SUBMITTED', step: 'DONE' });
    expect(
      reasonOf(
        await call(app, 'POST', `/driver-app/trips/${s.tripId}/decline`, s.userId, {
          reason: 'Changed my mind',
        }),
      ),
    ).toBe('CUSTODY_IN_PROGRESS');
    expect(
      (await outbox(app, 'logistics.custody_changed.v1', 'tripId', s.tripId))[0],
    ).toMatchObject({ status: 'SUBMITTED', assignmentVersion: 1 });
  });

  it('excursion: out-of-range reading opens TEMP_EXCURSION and blocks submit until LOG resolves it', async () => {
    const s = await setup();
    await ready(s);
    const bad = await call(app, 'POST', `${base(s.tripId)}/readings`, s.userId, reading(s, 9.4, 0));
    expect(data(bad)).toMatchObject({ status: 'EXCURSION', range: { minC: 2, maxC: 8 } });
    expect(reasonOf(await submit(s))).toBe('READINGS_INCOMPLETE');
    await call(app, 'POST', `${base(s.tripId)}/readings`, s.userId, reading(s, 5, -1));
    expect(reasonOf(await submit(s))).toBe('TEMP_EXCURSION');
    const list = data<{ exceptionId: string; type: string; version: number }[]>(
      await call(
        app,
        'GET',
        `/logistics/exceptions?warehouseId=${W}&type=TEMP_EXCURSION&tripId=${s.tripId}`,
        supervisor,
      ),
    );
    expect(list).toHaveLength(1);
    const ex = list[0];
    const ack = await call(
      app,
      'POST',
      `/logistics/exceptions/${ex?.exceptionId ?? ''}/acknowledge`,
      supervisor,
      { expectedVersion: 0 },
    );
    expect(data(ack)).toMatchObject({ status: 'ACKNOWLEDGED', version: 1 });
    expect(
      (
        await call(
          app,
          'POST',
          `/logistics/exceptions/${ex?.exceptionId ?? ''}/resolve`,
          supervisor,
          { resolution: 'Repacked with fresh coolant', expectedVersion: 0 },
        )
      ).statusCode,
    ).toBe(409);
    await call(app, 'POST', `/logistics/exceptions/${ex?.exceptionId ?? ''}/resolve`, supervisor, {
      resolution: 'Repacked with fresh coolant',
      expectedVersion: 1,
    });
    expect((await submit(s)).statusCode).toBe(200);
  });

  it('issues block submit until the supervisor resolves them (exception follows)', async () => {
    const s = await setup();
    await ready(s);
    await call(app, 'POST', `${base(s.tripId)}/issues`, s.userId, {
      type: 'DAMAGE',
      packageIds: [s.ambientBox.packageId],
      note: 'Lid cracked',
    });
    expect(reasonOf(await submit(s))).toBe('OPEN_ISSUES');
    const view = data<{ custodyId: string; issues: { issueId: string }[] }>(
      await call(app, 'GET', base(s.tripId), s.userId),
    );
    const issueId = view.issues[0]?.issueId ?? '';
    const other = staff([], { [randomUUID()]: ['logistics.custody_ack'] });
    expect(
      (
        await call(
          app,
          'POST',
          `/logistics/custody/${view.custodyId}/issues/${issueId}/resolve`,
          other,
          { action: 'REPACKED', note: 'Shipper replaced' },
        )
      ).statusCode,
    ).toBe(404);
    const resolved = await call(
      app,
      'POST',
      `/logistics/custody/${view.custodyId}/issues/${issueId}/resolve`,
      supervisor,
      { action: 'REPACKED', note: 'Shipper replaced' },
    );
    expect(data(resolved)).toMatchObject({ status: 'RESOLVED' });
    const open = await db().lgxException.count({
      where: { refId: issueId, status: { not: 'RESOLVED' } },
    });
    expect(open).toBe(0);
    expect((await submit(s)).statusCode).toBe(200);
  });

  it('supervisor: scoped queue, send back (DRAFT), confirm once (×10 race), event with the boxes', async () => {
    const s = await setup();
    await ready(s);
    await submit(s);
    const queue = data<{ custodyId: string; version: number }[]>(
      await call(app, 'GET', `/logistics/custody?warehouseId=${W}`, supervisor),
    );
    const mine = await db().lgxCustody.findFirstOrThrow({ where: { tripId: s.tripId } });
    expect(queue.some((c) => c.custodyId === mine.id)).toBe(true);
    const elsewhere = staff([], { [randomUUID()]: ['logistics.custody_ack'] });
    expect((await call(app, 'GET', `/logistics/custody/${mine.id}`, elsewhere)).statusCode).toBe(
      404,
    );
    const back = await call(app, 'POST', `/logistics/custody/${mine.id}/reject`, supervisor, {
      reason: 'Seal number mismatch on box 1',
      expectedVersion: mine.version,
    });
    expect(data(back)).toMatchObject({ status: 'DRAFT' });
    expect(data(await call(app, 'GET', base(s.tripId), s.userId))).toMatchObject({
      status: 'DRAFT',
      rejectReason: 'Seal number mismatch on box 1',
    });
    await submit(s);
    const fresh = await db().lgxCustody.findUniqueOrThrow({ where: { id: mine.id } });
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `/logistics/custody/${mine.id}/confirm`, lead, {
          expectedVersion: fresh.version,
        }),
      ),
    );
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    const accepted = (await outbox(app, 'logistics.custody_changed.v1', 'tripId', s.tripId)).filter(
      (e) => e.status === 'ACCEPTED',
    );
    expect(accepted).toHaveLength(1);
    expect(new Set(accepted[0]?.packageIds as string[])).toEqual(
      new Set([s.coldBox.packageId, s.ambientBox.packageId]),
    );
    expect(
      (await db().lgxTripView.findUniqueOrThrow({ where: { tripId: s.tripId } })).custodyStatus,
    ).toBe('ACCEPTED');
  });

  it('a reassignment cancels the live custody; the new assignment starts fresh', async () => {
    const s = await setup();
    await ready(s);
    await submit(s);
    await deliver(app, 'dispatch.trip_changed.v1', {
      tripId: s.tripId,
      tripNo: `TRP-${s.tripId.slice(0, 6)}`,
      warehouseId: W,
      type: 'STANDARD',
      status: 'PLANNED',
      driverId: s.driverId,
      vehicleId: s.vehicleId,
      assignmentVersion: 2,
      changes: ['ASSIGNMENT'],
      shipmentIds: [randomUUID()],
      plannedDepartAt: null,
      departedAt: null,
      completedAt: null,
      version: 2,
    });
    const rows = await db().lgxCustody.findMany({ where: { tripId: s.tripId } });
    expect(rows.map((r) => [r.status, r.cancelReason])).toEqual([['CANCELLED', 'REASSIGNED']]);
    expect(
      (await outbox(app, 'logistics.custody_changed.v1', 'tripId', s.tripId))[0],
    ).toMatchObject({ status: 'CANCELLED' });
    expect(data(await call(app, 'GET', base(s.tripId), s.userId))).toMatchObject({
      status: 'NOT_STARTED',
      scannedCount: 0,
    });
    expect(
      (await db().lgxTripView.findUniqueOrThrow({ where: { tripId: s.tripId } })).custodyStatus,
    ).toBeNull();
  });

  it('race: 10 concurrent first scans of one box → one custody, one scan', async () => {
    const s = await setup();
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `${base(s.tripId)}/scans`, s.userId, { code: s.coldBox.shipperTag }),
      ),
    );
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(await db().lgxCustody.count({ where: { tripId: s.tripId } })).toBe(1);
    expect(
      await db().lgxCustodyScan.count({
        where: {
          custodyId: (await db().lgxCustody.findFirstOrThrow({ where: { tripId: s.tripId } })).id,
        },
      }),
    ).toBe(1);
  });

  it('cold loads are refused on a cold-blocked shift', async () => {
    const s = await setup({ coldOk: false });
    await ready(s);
    const res = await submit(s);
    expect(reasonOf(res)).toBe('COLD_BLOCKED');
  });

  it('long shifts raise one LONG_SHIFT exception', async () => {
    const s = await setup();
    const shift = await db().lgxShift.findFirstOrThrow({
      where: { driverId: s.driverId, status: 'OPEN' },
    });
    await db().lgxShift.update({
      where: { id: shift.id },
      data: { startedAt: new Date(Date.now() - 15 * 3_600_000) },
    });
    await deliver(app, 'dispatch.trip_changed.v1', {
      tripId: s.tripId,
      tripNo: `TRP-${s.tripId.slice(0, 6)}`,
      warehouseId: W,
      type: 'STANDARD',
      status: 'DEPARTED',
      driverId: s.driverId,
      vehicleId: s.vehicleId,
      assignmentVersion: 1,
      changes: ['STATUS'],
      shipmentIds: [randomUUID()],
      plannedDepartAt: null,
      departedAt: new Date().toISOString(),
      completedAt: null,
      version: 3,
    });
    const shifts = app.diContainer.resolve('shiftsService');
    await shifts.autoClose();
    await shifts.autoClose();
    expect(await db().lgxException.count({ where: { type: 'LONG_SHIFT', refId: shift.id } })).toBe(
      1,
    );
  });
});
