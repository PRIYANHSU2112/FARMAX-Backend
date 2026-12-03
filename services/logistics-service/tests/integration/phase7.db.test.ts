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

/** D-67 Phase 7: node drop of a TRANSFER trip, confirmed by the destination supervisor. */
describe.skipIf(DB_URL === undefined)('logistics-service Phase 7 against Postgres', () => {
  let app: FastifyInstance;
  const W = randomUUID();
  const DEST = randomUUID();
  let destSupervisor: string;
  let originSupervisor: string;

  beforeAll(async () => {
    app = await buildTestApp();
    destSupervisor = staff([], { [DEST]: ['logistics.custody_ack', 'drivers.view'] });
    originSupervisor = staff([], { [W]: ['logistics.custody_ack', 'drivers.view'] });
  });
  afterAll(() => app.close());
  const db = () => app.diContainer.resolve('db');

  /** A driver on a DEPARTED transfer trip with an open shift; one drop (2 boxes, one cold). */
  const onTheRoad = async () => {
    const vehicleId = randomUUID();
    await deliver(app, 'dispatch.vehicle_changed.v1', {
      vehicleId,
      regNo: `AP39X${String(Math.floor(Math.random() * 90_000) + 10_000)}`,
      warehouseId: W,
      carrierId: null,
      vehicleClass: 'TRUCK',
      refrigerated: true,
      status: 'ACTIVE',
      version: 0,
    });
    await db().lgxVehicleCompliance.update({
      where: { vehicleId },
      data: { eligible: true, coldEligible: true },
    });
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
    await db().lgxShift.create({
      data: {
        driverId,
        vehicleId,
        warehouseId: W,
        startOdometerKm: 5000,
        checklist: {},
        answers: [],
        startLat: '16.750000',
        startLng: '81.680000',
      },
    });
    const tripId = randomUUID();
    await deliver(app, 'dispatch.trip_changed.v1', {
      tripId,
      tripNo: `TRP-${tripId.slice(0, 6)}`,
      warehouseId: W,
      type: 'TRANSFER',
      status: 'DEPARTED',
      driverId,
      vehicleId,
      assignmentVersion: 1,
      changes: ['STATUS'],
      shipmentIds: [],
      plannedDepartAt: null,
      departedAt: new Date().toISOString(),
      completedAt: null,
      version: 1,
    });
    const transferId = randomUUID();
    const trNo = `TR-2612-${String(Math.floor(Math.random() * 9000) + 1000)}`;
    const box = (boxNo: number, cold: boolean) => ({
      packageId: randomUUID(),
      boxNo,
      packageType: 'BOX',
      shipperTag: `SHX-${tripId.slice(0, 4).toUpperCase()}${String(boxNo)}`,
      loggerSerial: cold ? `LGX-${tripId.slice(0, 4).toUpperCase()}` : null,
      sealNo: `S-${String(boxNo)}`,
      coolantCount: cold ? 4 : 0,
      tempRange: cold ? { minC: 2, maxC: 8 } : { minC: null, maxC: null },
      transferId,
      trNo,
    });
    const node = {
      id: DEST,
      code: 'NZV',
      name: 'Nuzvid Depot',
      city: 'Nuzvid',
      district: 'Eluru',
      lat: 16.79,
      lng: 80.85,
    };
    const manifest: Manifest = {
      tripId,
      tripNo: `TRP-${tripId.slice(0, 6)}`,
      type: 'TRANSFER',
      status: 'DEPARTED',
      assignmentVersion: 1,
      driverResponse: 'ACCEPTED',
      plannedDepartAt: null,
      departedAt: new Date().toISOString(),
      etaAt: null,
      completedAt: null,
      warehouse: { ...node, id: W, code: 'MTH', name: 'Mother warehouse' },
      vehicle: null,
      lastPosition: null,
      stops: [],
      drops: [
        {
          seq: 1,
          stopRef: DEST,
          warehouse: node,
          dropCustodyStatus: 'NONE',
          transfers: [
            { transferId, trNo, status: 'IN_TRANSIT', dropCustodyStatus: 'NONE', lines: 2 },
          ],
          packages: [box(1, true), box(2, false)],
        },
      ],
    };
    warehouse.manifests.set(tripId, manifest);
    return { userId, driverId, tripId, trNo, packages: manifest.drops?.[0]?.packages ?? [] };
  };

  it('drop stepper at the destination → submit → destination supervisor confirms once (DROP event); paid per drop', async () => {
    const r = await onTheRoad();
    const url = `/driver-app/trips/${r.tripId}/drops/${DEST}/custody`;
    expect(
      (
        await call(
          app,
          'GET',
          `/driver-app/trips/${r.tripId}/drops/${randomUUID()}/custody`,
          r.userId,
        )
      ).statusCode,
    ).toBe(404);
    expect(data(await call(app, 'GET', url, r.userId))).toMatchObject({
      kind: 'DROP',
      stopRef: DEST,
      status: 'NOT_STARTED',
      step: 'SCAN',
      expectedCount: 2,
      node: { id: DEST, name: 'Nuzvid Depot' },
    });
    // The pickup steps are closed once the trip left.
    expect(
      reasonOf(
        await call(app, 'POST', `/driver-app/trips/${r.tripId}/custody/scans`, r.userId, {
          code: 'X-123',
        }),
      ),
    ).toBe('TRIP_NOT_OPEN');
    const [cold, dry] = r.packages;
    expect(
      data(await call(app, 'POST', `${url}/scans`, r.userId, { code: `${r.trNo}-1` })),
    ).toMatchObject({ scannedCount: 1 });
    expect(
      reasonOf(await call(app, 'POST', `${url}/scans`, r.userId, { code: cold?.shipperTag ?? '' })),
    ).toBe('ALREADY_SCANNED');
    await call(app, 'POST', `${url}/scans`, r.userId, { code: dry?.shipperTag ?? '' });
    const rules = await app.diContainer.resolve('settingsService').get('custody');
    await call(app, 'PUT', `${url}/condition`, r.userId, {
      checks: rules.conditionItems.map((i) => ({ key: i.key, ok: true })),
    });
    // Drop readings need the logger's min / max (arrival check).
    const reading = {
      packageId: cold?.packageId,
      loggerSerial: cold?.loggerSerial,
      currentC: 5.2,
      minC: 3.9,
      maxC: 6.8,
      loggerStarted: true,
      readAt: new Date().toISOString(),
      source: 'MANUAL',
    };
    expect(data(await call(app, 'POST', `${url}/readings`, r.userId, reading))).toMatchObject({
      status: 'COMPLIANT',
    });
    const submitted = await call(app, 'POST', `${url}/submit`, r.userId, {
      lat: 16.79,
      lng: 80.85,
    });
    expect(submitted.statusCode, submitted.body).toBe(200);
    expect(data(submitted)).toMatchObject({ status: 'SUBMITTED', step: 'DONE' });

    const c = await db().lgxCustody.findFirstOrThrow({ where: { tripId: r.tripId, kind: 'DROP' } });
    expect(c).toMatchObject({ stopRef: DEST, warehouseId: DEST });
    // The origin node does not see it; the destination confirms it (x10 → once).
    expect(
      (await call(app, 'GET', `/logistics/custody/${c.id}`, originSupervisor)).statusCode,
    ).toBe(404);
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `/logistics/custody/${c.id}/confirm`, destSupervisor, {
          expectedVersion: c.version,
        }),
      ),
    );
    expect(results.filter((x) => x.statusCode === 200)).toHaveLength(1);
    const events = (await outbox(app, 'logistics.custody_changed.v1', 'tripId', r.tripId)) as {
      kind: string;
      stopRef: string;
      status: string;
    }[];
    expect(events.map((e) => [e.kind, e.stopRef, e.status])).toEqual([
      ['DROP', DEST, 'ACCEPTED'],
      ['DROP', DEST, 'SUBMITTED'],
    ]);
    // The trip's pickup state is untouched by a drop.
    expect(
      (await db().lgxTripView.findUniqueOrThrow({ where: { tripId: r.tripId } })).custodyStatus,
    ).toBeNull();
    const drops = await app.diContainer.resolve('custodyService').acceptedDrops([r.tripId]);
    expect(drops.get(r.tripId)).toBe(1);
  });
});
