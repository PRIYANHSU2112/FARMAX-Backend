import { randomInt, randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, data, deliver, outbox, reasonOf, staff } from './harness.js';

/**
 * D-80 P3 delivery fee rates: draft CRUD (version guards), maker-checker publish (one PENDING,
 * approver ≠ requester, frozen + immutable versions, races) and lanes (district average,
 * overrides, lane versions, chunked events, stale job stamps).
 */
let app: FastifyInstance;
const P = '/admin/logistics/delivery-rates';
const maker = staff(['delivery_rates.view', 'delivery_rates.manage']);
const checkers = Array.from({ length: 10 }, () =>
  staff(['delivery_rates.view', 'delivery_rates.approve']),
);
const viewer = staff(['delivery_rates.view']);
const types: string[] = [];
const warehouses: string[] = [];
const pins: string[] = [];
const fuel: string[] = [];
const pin = () => {
  let p: string;
  do p = String(randomInt(900_000, 999_999));
  while (pins.includes(p));
  pins.push(p);
  return p;
};
const code = () => `IT_${randomUUID().slice(0, 8).toUpperCase().replaceAll('-', '')}`;

describe.skipIf(DB_URL === undefined)('D-80 P3 delivery fee rates (logistics)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    const db = app.diContainer.resolve('db');
    // A test that failed half-way must not leave a PENDING publish behind (it blocks the next run).
    const pending = await db.lgxDeliveryRatePublish.findMany({ where: { status: 'PENDING' } });
    for (const p of pending)
      await call(
        app,
        'POST',
        `${P}/publishes/${p.id}/cancel`,
        p.requestedBy === maker ? maker : maker,
      );
    await db.lgxDeliveryRateCard.deleteMany({ where: { vehicleTypeId: { in: types } } });
    await db.lgxVehicleTypeCost.deleteMany({ where: { vehicleTypeId: { in: types } } });
    await db.lgxVehicleType.deleteMany({ where: { id: { in: types } } });
    await db.lgxDeliveryLane.deleteMany({ where: { warehouseId: { in: warehouses } } });
    await db.lgxLaneOverride.deleteMany({ where: { warehouseId: { in: warehouses } } });
    await db.lgxWarehouseCoverage.deleteMany({ where: { warehouseId: { in: warehouses } } });
    await db.lgxWarehouse.deleteMany({ where: { warehouseId: { in: warehouses } } });
    await db.lgxPincodeGeo.deleteMany({ where: { pinCode: { in: pins } } });
    await db.lgxFuelPrice.deleteMany({ where: { id: { in: fuel } } });
    await app.close();
  });

  const draftType = async () => {
    const t = await call(app, 'POST', `${P}/vehicle-types`, maker, {
      code: code(),
      name: 'IT small truck',
      maxGrams: 750_000,
      maxKm: 200,
    });
    expect(t.statusCode).toBe(201);
    const id = data<{ id: string }>(t).id;
    types.push(id);
    return id;
  };
  const complete = async (vehicleTypeId: string) => {
    const c = await call(app, 'POST', `${P}/cards`, maker, {
      vehicleTypeId,
      kind: 'NORMAL',
      basePaise: 6_000,
      includedGrams: 20_000,
      perKmPaise: 1_400,
      routeShareBp: 2_500,
      perExtraKgPaise: 200,
    });
    expect(c.statusCode).toBe(201);
    const k = await call(app, 'POST', `${P}/costs`, maker, {
      vehicleTypeId,
      perKmPaise: 1_400,
      driverPaise: 80_000,
      helperPaise: 50_000,
      tollsPaise: 20_000,
      routeKm: 120,
      drops: 12,
    });
    expect(k.statusCode).toBe(201);
    return {
      card: data<{ id: string }>(c),
      cost: data<{ id: string; costPerDropPaise: number }>(k),
    };
  };

  it('draft CRUD: version guards, duplicate scope 409, cost per drop, viewers cannot write', async () => {
    const id = await draftType();
    const { cost } = await complete(id);
    // (120 × ₹14 + 800 + 500 + 200) ÷ 12 = ₹265
    expect(cost.costPerDropPaise).toBe(26_500);
    const dup = await call(app, 'POST', `${P}/costs`, maker, {
      vehicleTypeId: id,
      perKmPaise: 1,
      driverPaise: 1,
      helperPaise: 1,
      tollsPaise: 1,
      routeKm: 1,
      drops: 1,
    });
    expect([dup.statusCode, reasonOf(dup)]).toEqual([409, 'COST_EXISTS']);
    const edits = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        call(app, 'PATCH', `${P}/vehicle-types/${id}`, maker, {
          name: `n${i}`,
          expectedVersion: 0,
        }),
      ),
    );
    expect(edits.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(edits.filter((r) => reasonOf(r) === 'VERSION_CONFLICT')).toHaveLength(9);
    expect(
      (
        await call(app, 'POST', `${P}/vehicle-types`, viewer, {
          code: code(),
          name: 'IT viewer',
          maxGrams: 1,
        })
      ).statusCode,
    ).toBe(403);
  });

  it('diesel price: corrected price keeps its date, both prices audited, viewers cannot edit', async () => {
    // A day long ago: never the price in force.
    const effectiveOn = `19${String(randomInt(10, 99))}-01-${String(randomInt(10, 28))}`;
    const added = await call(app, 'POST', `${P}/fuel-prices`, maker, {
      effectiveOn,
      pricePaise: 9_300,
    });
    expect(added.statusCode).toBe(201);
    const { id } = data<{ id: string }>(added);
    fuel.push(id);
    const url = `${P}/fuel-prices/${id}`;
    const edited = await call(app, 'PATCH', url, maker, { pricePaise: 9_450 });
    expect(edited.statusCode).toBe(200);
    expect(data(edited)).toMatchObject({ id, effectiveOn, pricePaise: 9_450 });
    const moved = { pricePaise: 9_450, effectiveOn: '1999-01-01' };
    expect((await call(app, 'PATCH', url, maker, moved)).statusCode).toBe(422);
    expect((await call(app, 'PATCH', url, maker, { pricePaise: 0 })).statusCode).toBe(422);
    expect((await call(app, 'PATCH', url, viewer, { pricePaise: 1 })).statusCode).toBe(403);
    const missing = `${P}/fuel-prices/${randomUUID()}`;
    expect((await call(app, 'PATCH', missing, maker, { pricePaise: 1 })).statusCode).toBe(404);
    // Five edits at once serialise: each audit row starts from the price the one before it left.
    const prices = [1, 2, 3, 4, 5];
    const edits = await Promise.all(
      prices.map((pricePaise) => call(app, 'PATCH', url, maker, { pricePaise })),
    );
    expect(edits.every((r) => r.statusCode === 200)).toBe(true);
    const audit = await app.diContainer.resolve('db').lgxAuditLog.findMany({
      where: { action: 'delivery_rates.fuel.updated', targetId: id },
    });
    const before = audit.map((a) => (a.before as { pricePaise: number }).pricePaise);
    expect([before.length, new Set(before).size]).toEqual([6, 6]);
  });

  it('courier + bulk lists: replaced whole, 10 savers from one version → one wins', async () => {
    const lists = [
      [
        'courier',
        'zones',
        {
          bands: [{ upToGrams: 1_000, chargePaise: 6_000, costPaise: 4_500 }],
          extraChargePaise: 4_000,
          extraCostPaise: 3_000,
        },
      ],
      ['bulk', 'rows', { warehouseId: null, perTonnePaise: 60_000, minPaise: 150_000 }],
    ] as const;
    for (const [path, key, row] of lists) {
      const read = async () =>
        data<{ version: number } & Record<string, { upToKm: number }[]>>(
          await call(app, 'GET', `${P}/${path}`, maker),
        );
      const before = await read();
      const saves = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          call(app, 'PUT', `${P}/${path}`, maker, {
            [key]: [{ ...row, upToKm: 100 + i }],
            expectedVersion: before.version,
          }),
        ),
      );
      const won = saves.filter((r) => r.statusCode === 200);
      expect(won).toHaveLength(1);
      expect(saves.filter((r) => r.statusCode === 409)).toHaveLength(9);
      // The answer is the saved list (read inside the transaction), not the one before it.
      const saved = data<{ version: number } & Record<string, { upToKm: number }[]>>(won[0]!);
      const now = await read();
      expect(saved).toEqual(now);
      expect(now[key]).toHaveLength(1);
      const undo = await call(app, 'PUT', `${P}/${path}`, maker, {
        [key]: [],
        expectedVersion: now.version,
      });
      expect(undo.statusCode).toBe(200);
      expect((await read()).version).toBe(0);
    }
  });

  it('publish: one PENDING, never by the requester, frozen snapshot, next version + event, immutable', async () => {
    const id = await draftType();
    await complete(id);
    const reqs = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `${P}/publishes`, maker, { reason: 'IT publish rates' }),
      ),
    );
    expect(reqs.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(reqs.filter((r) => reasonOf(r) === 'PUBLISH_PENDING')).toHaveLength(9);
    const pub = data<{ publishId: string }>(reqs.find((r) => r.statusCode === 201) ?? reqs[0]!);
    // The draft changes after the request: the approved version is the frozen one.
    await call(app, 'PATCH', `${P}/vehicle-types/${id}`, maker, {
      status: 'PAUSED',
      expectedVersion: 0,
    });

    const own = await call(app, 'POST', `${P}/publishes/${pub.publishId}/approve`, maker, {});
    expect(own.statusCode).toBe(403); // maker lacks approve; SoD is checked below with a checker
    const before = await app.diContainer.resolve('deliveryRatesRepository').latestVersion();
    const approvals = await Promise.all(
      checkers.map((c) =>
        call(app, 'POST', `${P}/publishes/${pub.publishId}/approve`, c, {
          reason: 'Checked in simulator',
        }),
      ),
    );
    expect(approvals.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(approvals.filter((r) => reasonOf(r) === 'PUBLISH_DECIDED')).toHaveLength(9);
    const done = data<{ version: number; status: string }>(
      approvals.find((r) => r.statusCode === 200)!,
    );
    expect(done).toMatchObject({ status: 'PUBLISHED', version: before + 1 });
    const events = await outbox(
      app,
      'logistics.delivery_rates_published.v1',
      'version',
      done.version as never,
    );
    expect(events).toHaveLength(1);
    const rates = events[0]?.rates as { version: number; vehicleTypes: { code: string }[] };
    expect(rates.version).toBe(done.version);
    expect(rates.vehicleTypes.length).toBeGreaterThan(0); // frozen before the type was paused
    // --resend sends the same live version again.
    expect(await app.diContainer.resolve('deliveryRatesService').resendRates('it')).toBe(
      done.version,
    );
    const sent = await outbox(
      app,
      'logistics.delivery_rates_published.v1',
      'version',
      done.version as never,
    );
    expect(sent).toHaveLength(2);
    expect(sent[1]?.rates).toEqual(events[0]?.rates);

    const db = app.diContainer.resolve('db');
    await expect(
      db.lgxDeliveryRatePublish.update({
        where: { id: pub.publishId },
        data: { reason: 'changed' },
      }),
    ).rejects.toThrow(/cannot change/);
    await expect(
      db.lgxDeliveryRatePublish.delete({ where: { id: pub.publishId } }),
    ).rejects.toThrow(/append-only/);
    await call(app, 'PATCH', `${P}/vehicle-types/${id}`, maker, {
      status: 'ACTIVE',
      expectedVersion: 1,
    });
  });

  it('a checker who requested cannot approve their own; requester cancels; incomplete draft 422', async () => {
    const both = staff(['delivery_rates.view', 'delivery_rates.manage', 'delivery_rates.approve']);
    const r = await call(app, 'POST', `${P}/publishes`, both, { reason: 'IT own approval' });
    expect(r.statusCode).toBe(201);
    const id = data<{ publishId: string }>(r).publishId;
    const self = await call(app, 'POST', `${P}/publishes/${id}/approve`, both, {});
    expect([self.statusCode, reasonOf(self)]).toEqual([403, 'SEGREGATION_OF_DUTIES']);
    expect((await call(app, 'POST', `${P}/publishes/${id}/cancel`, maker)).statusCode).toBe(403);
    const c = await call(app, 'POST', `${P}/publishes/${id}/cancel`, both);
    expect(data<{ status: string }>(c).status).toBe('CANCELLED');

    const lonely = await draftType(); // no card, no cost
    const bad = await call(app, 'POST', `${P}/publishes`, maker, { reason: 'IT incomplete' });
    expect([bad.statusCode, reasonOf(bad)]).toEqual([422, 'DRAFT_INCOMPLETE']);
    await call(app, 'PATCH', `${P}/vehicle-types/${lonely}`, maker, {
      status: 'PAUSED',
      expectedVersion: 0,
    });
  });

  it('lanes: district average, override wins, new lane version only on change, chunked events', async () => {
    const w = randomUUID();
    warehouses.push(w);
    await deliver(app, 'warehouse.upserted.v1', {
      warehouseId: w,
      version: 1,
      code: `IT-${w.slice(0, 6)}`,
      name: 'IT',
      type: 'DEPOT',
      status: 'ACTIVE',
      parentWarehouseId: null,
      addressLine: 'x',
      city: 'Tanuku',
      district: 'WG',
      stateCode: '37',
      pinCode: '534211',
      latitude: '16.757000',
      longitude: '81.681000',
      temperatureClasses: ['AMB'],
      isAllocatable: true,
      priority: 100,
      deleted: false,
      servesAllPins: false,
    });
    const [a, b, c] = [pin(), pin(), pin()];
    await app.diContainer.resolve('deliveryRatesService').importGeo([
      { pinCode: a, lat: 16.757, lng: 81.681, district: 'ITD', stateCode: '37' },
      { pinCode: b, lat: 16.9, lng: 81.681, district: 'ITD', stateCode: '37' },
      { pinCode: c, lat: null, lng: null, district: 'ITD', stateCode: '37' },
    ]);
    await deliver(app, 'warehouse.coverage_replaced.v1', {
      warehouseId: w,
      coverageVersion: 1,
      entries: [a, b, c].map((pinCode) => ({ pinCode, priority: 1 })),
    });
    const svc = app.diContainer.resolve('deliveryRatesService');
    const db = app.diContainer.resolve('db');
    expect(
      (await db.lgxWarehouse.findUnique({ where: { warehouseId: w } }))?.lanesDirtyAt,
    ).not.toBeNull();

    const first = await svc.rebuildLanes(w, 'it');
    expect(first).toMatchObject({
      changed: true,
      laneVersion: 1,
      lanes: 3,
      estimated: 1,
      unmeasured: 0,
    });
    expect(
      (await db.lgxWarehouse.findUnique({ where: { warehouseId: w } }))?.lanesDirtyAt,
    ).toBeNull();
    const ev = await outbox(app, 'logistics.delivery_lanes_changed.v1', 'warehouseId', w);
    expect(ev[0]).toMatchObject({ laneVersion: 1, chunk: 1, of: 1 });
    expect((ev[0]?.lanes as unknown[]).length).toBe(3);
    expect(await svc.rebuildLanes(w, 'it')).toMatchObject({ changed: false, laneVersion: 1 });

    const o = await call(app, 'PUT', `${P}/lanes/${w}/${c}`, maker, {
      roadKm: 42.5,
      reason: 'IT measured on the road',
    });
    expect(o.statusCode).toBe(200);
    // A job for an older stamp skips; the rebuild for the current stamp runs.
    expect(await svc.rebuildLanes(w, 'it', { stamp: new Date(0) })).toMatchObject({
      skipped: 'SUPERSEDED',
    });
    expect(await svc.rebuildLanes(w, 'it')).toMatchObject({
      changed: true,
      laneVersion: 2,
      estimated: 0,
    });
    // --resend: nothing changed, yet the lanes go out again as the next version.
    expect(await svc.rebuildLanes(w, 'it', { resend: true })).toMatchObject({ laneVersion: 3 });
    const again = await outbox(app, 'logistics.delivery_lanes_changed.v1', 'warehouseId', w);
    expect(again.map((e) => e.laneVersion).sort()).toEqual([1, 2, 3]);
    const list = await call(app, 'GET', `${P}/lanes?warehouseId=${w}&pinCode=${c}`, viewer);
    expect(data<{ roadKm: number; source: string }[]>(list)[0]).toMatchObject({
      roadKm: 42.5,
      source: 'ADMIN',
    });

    // Serves all PINs: every known PIN (> 1,000) → several chunks of one version.
    const many = Array.from({ length: 1_100 }, () => ({
      pinCode: pin(),
      lat: 16.8,
      lng: 81.7,
      district: 'ITD',
      stateCode: '37',
    }));
    await svc.importGeo(many);
    await deliver(app, 'warehouse.upserted.v1', {
      warehouseId: w,
      version: 2,
      code: `IT-${w.slice(0, 6)}`,
      name: 'IT',
      type: 'DEPOT',
      status: 'ACTIVE',
      parentWarehouseId: null,
      addressLine: 'x',
      city: 'Tanuku',
      district: 'WG',
      stateCode: '37',
      pinCode: '534211',
      latitude: '16.757000',
      longitude: '81.681000',
      temperatureClasses: ['AMB'],
      isAllocatable: true,
      priority: 100,
      deleted: false,
      servesAllPins: true,
    });
    const all = await svc.rebuildLanes(w, 'it');
    expect(all.laneVersion).toBe(4);
    expect(all.lanes).toBeGreaterThan(1_100);
    const chunks = (
      await outbox(app, 'logistics.delivery_lanes_changed.v1', 'warehouseId', w)
    ).filter((e) => e.laneVersion === 4);
    expect(chunks.map((e) => e.chunk).sort()).toEqual(
      Array.from({ length: chunks[0]?.of as number }, (_, i) => i + 1),
    );
    expect(chunks.reduce((n, e) => n + (e.lanes as unknown[]).length, 0)).toBe(all.lanes);
  });

  it('simulator quotes the draft from km; viewers can simulate', async () => {
    const id = await draftType();
    await complete(id);
    const r = await call(app, 'POST', `${P}/simulate`, viewer, {
      warehouseId: randomUUID(),
      km: 25,
      normalGrams: 20_000,
    });
    expect(r.statusCode).toBe(200);
    const body = data<{
      quote: { status: string; fullFeePaise: number };
      farmxCost: { normalPaise: number | null };
    }>(r);
    expect(body.quote.status).toBe('OK');
    expect(body.quote.fullFeePaise).toBeGreaterThanOrEqual(4_900);
    expect(body.farmxCost.normalPaise).not.toBeNull();
  });
});
