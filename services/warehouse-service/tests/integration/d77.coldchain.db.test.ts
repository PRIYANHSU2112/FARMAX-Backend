import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, data, errorOf, inventoryCutover, productFacts, randomCode, staff } from './harness.js';

/** D-77 W10: replay-safe ingest, one open excursion per sensor, escalation → holds → release, policy SoD + race. */
let app: FastifyInstance;
const BASE = ['warehouse.view', 'warehouse.configure', 'warehouse.create', 'inventory.view', 'inventory.receive', 'quality.view', 'quality.hold_create', 'quality.hold_release'];
const manager = staff([...BASE, 'cold_chain.view', 'cold_chain.manage']);
const checker = staff(['cold_chain.view', 'cold_chain.manage']);
const qa = staff(['quality.view', 'quality.hold_create', 'quality.deviation_close', 'cold_chain.view']);
const viewer = staff(['cold_chain.view']);
const superAdmin = staff([...BASE, 'cold_chain.view', 'cold_chain.manage', 'inventory.quarantine_release', 'quality.deviation_close']);
const A = randomUUID();
const TAG = randomUUID().slice(0, 4).toUpperCase();
let W = '';
let zoneId = '';
let batchId = '';
let sensorId = '';
let key = '';
let kid = '';

const db = () => app.diContainer.resolve('db');
const minsAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const ingest = (readings: object[], k = key) => call(app, 'POST', '/iot/coldchain/readings', undefined, { readings }, { 'x-device-key': k });
const summary = () => db().wmsStockSummary.findUniqueOrThrow({ where: { warehouseId_variantId: { warehouseId: W, variantId: A } } });
interface Exc {
  id: string;
  status: string;
  level: number;
  version: number;
  holdIds: string[];
  investigationId: string | null;
}
const excursion = async (id: string) => data<Exc>(await call(app, 'GET', `/wms/coldchain/excursions/${id}`, manager));

describe.skipIf(DB_URL === undefined)('D-77 W10 cold chain (Postgres)', () => {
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
      sku: `CC-${A.slice(0, 4)}`,
      barcode: null,
      productName: 'ND Lasota vaccine 1000 doses',
      variantName: 'ND Lasota 1000 doses',
      manufacturerName: null,
      packSize: '1.000',
      packUnit: 'VIAL',
      isPrescriptionRequired: false,
      temperatureClass: 'CC_REF',
      shelfLifeMonths: 12,
      isActive: true,
      categoryId: randomUUID(),
      categoryPath: [randomUUID()],
      brandId: randomUUID(),
      brandName: 'VetBio',
      hsnCode: '3002',
      gstRate: '5.00',
      weightGrams: 50,
      minOrderQty: 1,
      maxOrderQty: null,
      version: 1,
    });
    W = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', superAdmin, {
        code: randomCode('cc'),
        name: 'IT D77 Cold chain',
        type: 'DEPOT',
        addressLine: 'Plot 9, Cold Park',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: '534003',
        temperatureClasses: ['CC_REF'],
      }),
    ).id;
    zoneId = data<{ id: string }>(
      await call(app, 'POST', `/admin/warehouses/${W}/zones`, superAdmin, { code: 'C', name: 'Cold room 1', temperatureClass: 'CC_REF' }),
    ).id;
    await call(app, 'POST', `/admin/warehouses/${W}/zones/${zoneId}/racks`, superAdmin, {
      maxWeightKg: 500,
      volumeM3: 5,
      generateBins: { count: 1, maxWeightKg: 400, volumeM3: 4 },
    });
    const [bin] = data<{ id: string }[]>(await call(app, 'GET', `/admin/warehouses/${W}/bins?limit=10`, superAdmin));
    const r = await call(
      app,
      'POST',
      '/admin/wms/stock/receipts',
      superAdmin,
      { warehouseId: W, lines: [{ variantId: A, batchNo: `V1-${TAG}`, expiryDate: '2027-09-01', qty: 40, binId: bin?.id, ownerType: 'FARMX' }] },
      { 'idempotency-key': randomUUID() },
    );
    expect(r.statusCode, r.body).toBe(201);
    batchId = data<{ lines: { batchId: string }[] }>(r).lines[0]?.batchId ?? '';
    const rel = await call(app, 'POST', '/wms/stock/quality/release', manager, { warehouseId: W, batchId });
    expect(rel.statusCode, rel.body).toBe(200);

    const gw = data<{ id: string }>(
      await call(app, 'POST', '/wms/coldchain/devices', manager, { warehouseId: W, kind: 'GATEWAY', code: `GW-${TAG}`, name: 'Room 1 gateway' }),
    );
    const s = await call(app, 'POST', '/wms/coldchain/devices', manager, {
      warehouseId: W,
      kind: 'SENSOR',
      code: `S1-${TAG}`,
      name: 'Room 1 probe',
      zoneId,
      gatewayId: gw.id,
    });
    expect(s.statusCode, s.body).toBe(201);
    sensorId = data<{ id: string }>(s).id;
    const dup = await call(app, 'POST', '/wms/coldchain/devices', manager, { warehouseId: W, kind: 'SENSOR', code: `S1-${TAG}`, name: 'Again', zoneId });
    expect(errorOf(dup).details?.reason).toBe('CODE_TAKEN');
    const k = await call(app, 'POST', `/wms/coldchain/devices/${gw.id}/keys`, manager);
    expect(k.statusCode, k.body).toBe(201);
    ({ key, kid } = data<{ key: string; kid: string }>(k));
    expect((await db().wmsColdGatewayKey.findUniqueOrThrow({ where: { kid } })).keyHash).not.toContain(key.split('.')[1]);
  });
  afterAll(async () => {
    await app.close();
  });

  it('ingest: a replayed batch ×10 adds nothing (count, rollup, MKT); bad key 401', async () => {
    const batch = Array.from({ length: 10 }, (_, i) => ({ sensor: `S1-${TAG}`, at: minsAgo(180 - i * 5), tempC: 4 + (i % 3) * 0.5 }));
    const first = await ingest([...batch, { sensor: 'NOPE', at: minsAgo(1), tempC: 5 }, { sensor: `S1-${TAG}`, at: minsAgo(-60), tempC: 5 }]);
    expect(first.statusCode, first.body).toBe(200);
    expect(data(first)).toMatchObject({ accepted: 10, duplicates: 0, rejected: [{ index: 10, reason: 'UNKNOWN_SENSOR' }, { index: 11, reason: 'TIME_OUT_OF_RANGE' }] });
    const report = async () =>
      data<{ devices: { readings: number; mktC: number | null }[] }>(
        await call(app, 'GET', `/wms/coldchain/reports?warehouseId=${W}&deviceId=${sensorId}&from=${minsAgo(240)}&to=${minsAgo(-1)}`, viewer),
      ).devices[0];
    const before = await report();
    expect(before?.readings).toBe(10);
    const replays = await Promise.all(Array.from({ length: 10 }, () => ingest(batch)));
    expect(replays.every((x) => x.statusCode === 200)).toBe(true);
    expect(replays.map((x) => data<{ accepted: number }>(x).accepted)).toEqual(Array(10).fill(0));
    expect(await db().wmsColdReading.count({ where: { deviceId: sensorId } })).toBe(10);
    const hours = await db().wmsColdReadingHour.findMany({ where: { deviceId: sensorId } });
    expect(hours.reduce((n, h) => n + h.count, 0)).toBe(10);
    expect(await report()).toEqual(before);
    expect(before?.mktC).toBeGreaterThan(4);
    expect(before?.mktC).toBeLessThan(5.1);

    expect((await ingest(batch, `${kid}.wrong`)).statusCode).toBe(401);
    expect((await ingest(batch, 'garbage')).statusCode).toBe(401);
    expect((await call(app, 'POST', '/iot/coldchain/readings', undefined, { readings: batch })).statusCode).toBe(401);
    // Keyset paging over readings never repeats or skips.
    const p1 = await call(app, 'GET', `/wms/coldchain/readings?warehouseId=${W}&from=${minsAgo(240)}&to=${minsAgo(-1)}&limit=6`, viewer);
    const next = p1.json<{ meta: { nextCursor: string | null } }>().meta.nextCursor;
    const p2 = await call(app, 'GET', `/wms/coldchain/readings?warehouseId=${W}&from=${minsAgo(240)}&to=${minsAgo(-1)}&limit=6&cursor=${encodeURIComponent(next ?? '')}`, viewer);
    const ats = [...data<{ at: string }[]>(p1), ...data<{ at: string }[]>(p2)].map((x) => x.at);
    expect(new Set(ats).size).toBe(10);
  });

  it('one open excursion per sensor; escalation ×10 → one set of holds; recovery → investigation → release → close', async () => {
    const before = await summary();
    // 10 concurrent gateway posts, each out of range (9.5 °C, below the 11 °C hard limit): one excursion.
    const posts = await Promise.all(Array.from({ length: 10 }, (_, i) => ingest([{ sensor: `S1-${TAG}`, at: minsAgo(75 - i), tempC: 9.5 + i * 0.1 }])));
    expect(posts.every((x) => x.statusCode === 200)).toBe(true);
    const open = await db().wmsColdExcursion.findMany({ where: { deviceId: sensorId, status: 'OPEN' } });
    expect(open).toHaveLength(1);
    const id = open[0]?.id ?? '';
    expect((await excursion(id)).level).toBeLessThan(3);
    const dash = data<{ rooms: { zoneId: string; state: string }[] }>(await call(app, 'GET', `/wms/coldchain/dashboard?warehouseId=${W}`, viewer));
    expect(dash.rooms.find((r) => r.zoneId === zoneId)?.state).toBe('EXCURSION');

    // Delayed job + sweep firing together: the room is held once.
    const ex = app.diContainer.resolve('coldExcursions');
    await Promise.all([...Array.from({ length: 10 }, () => ex.escalate(id)), ex.sweep()]);
    let e = await excursion(id);
    expect(e.level).toBe(3);
    expect(e.holdIds).toHaveLength(1);
    expect(await db().wmsQualityHold.count({ where: { sourceRef: id } })).toBe(1);
    expect((await summary()).quarantined).toBe(before.quarantined + 40);
    expect((await summary()).available).toBe(before.available - 40);

    expect(errorOf(await call(app, 'POST', `/wms/coldchain/excursions/${id}/dismiss`, manager, { expectedVersion: e.version, reason: 'Probe fault suspected' })).details?.reason).toBe(
      'HOLDS_EXIST',
    );
    expect(errorOf(await call(app, 'POST', `/wms/coldchain/excursions/${id}/investigate`, manager, { expectedVersion: e.version })).details?.reason).toBe('INVALID_STATE');

    // Back in range → RECOVERED with the batch's exposure.
    expect(data<{ accepted: number }>(await ingest([{ sensor: `S1-${TAG}`, at: minsAgo(2), tempC: 5 }])).accepted).toBe(1);
    e = await excursion(id);
    expect(e.status).toBe('RECOVERED');
    const exposure = data<{ cumulativeMinutes: number; status: string }>(await call(app, 'GET', `/wms/coldchain/batches/${batchId}/exposure`, viewer));
    expect(exposure.cumulativeMinutes).toBeGreaterThanOrEqual(60);
    expect(exposure.status).toBe('NO_POLICY');

    const inv = await call(app, 'POST', `/wms/coldchain/excursions/${id}/investigate`, manager, { expectedVersion: e.version });
    expect(inv.statusCode, inv.body).toBe(200);
    e = await excursion(id);
    expect(e.status).toBe('UNDER_INVESTIGATION');
    const qi = e.investigationId ?? '';
    let i = data<{ version: number }>(await call(app, 'GET', `/wms/quarantine/investigations/${qi}`, manager));
    i = data<{ version: number }>(
      await call(app, 'PATCH', `/wms/quarantine/investigations/${qi}`, manager, {
        expectedVersion: i.version,
        findings: 'Door seal failed for 70 minutes; MKT within label claim',
        rootCause: 'EQUIPMENT',
      }),
    );
    i = data<{ version: number }>(await call(app, 'POST', `/wms/quarantine/investigations/${qi}/submit`, manager, { expectedVersion: i.version }));
    const decided = await call(app, 'POST', `/wms/quarantine/investigations/${qi}/decide`, qa, { expectedVersion: i.version, decision: 'RELEASE', note: 'Stability data supports release' });
    expect(decided.statusCode, decided.body).toBe(200);
    const h = data<{ id: string; status: string; version: number }>(await call(app, 'GET', `/wms/quarantine/holds/${e.holdIds[0] ?? ''}`, manager));
    expect(h.status).toBe('DISPOSITION_PENDING');
    const rel = await call(app, 'POST', `/wms/quarantine/holds/${h.id}/disposition`, superAdmin, { type: 'RELEASE', expectedVersion: h.version, reason: 'Investigation cleared the stock' });
    expect(rel.statusCode, rel.body).toBe(200);
    expect((await summary()).available).toBe(before.available);

    const close = await Promise.all(
      Array.from({ length: 5 }, () => call(app, 'POST', `/wms/coldchain/excursions/${id}/close`, manager, { expectedVersion: e.version, reason: 'Investigation decided; stock released' })),
    );
    expect(close.filter((x) => x.statusCode === 200)).toHaveLength(1);
    expect((await excursion(id)).status).toBe('CLOSED');
    const csv = await call(app, 'GET', `/wms/coldchain/excursions/${id}/report.csv`, viewer);
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
  });

  it('alarm policy: maker ≠ activator; parallel activations leave one ACTIVE; retire key; revoked key 401', async () => {
    const draft = (minC: number) =>
      call(app, 'POST', '/wms/coldchain/alarm-policies', manager, {
        name: `Room 1 ${String(minC)}`,
        warehouseId: W,
        zoneId,
        minC,
        maxC: 8,
        hardMinC: 0,
        hardMaxC: 10,
        warnAfterMin: 10,
        criticalAfterMin: 20,
        holdAfterMin: 45,
      });
    const bad = await call(app, 'POST', '/wms/coldchain/alarm-policies', manager, {
      name: 'Inverted',
      warehouseId: W,
      zoneId,
      minC: 8,
      maxC: 2,
      hardMinC: 0,
      hardMaxC: 10,
      warnAfterMin: 10,
      criticalAfterMin: 20,
      holdAfterMin: 45,
    });
    expect(bad.statusCode).toBe(422);
    const p1 = data<{ id: string; version: number }>(await draft(2));
    const p2 = data<{ id: string; version: number }>(await draft(3));
    expect(errorOf(await call(app, 'POST', `/wms/coldchain/alarm-policies/${p1.id}/activate`, manager, { expectedVersion: 0 })).details?.reason).toBe('SOD_VIOLATION');
    const scoped = staff([], { [W]: ['cold_chain.view', 'cold_chain.manage'] });
    expect((await call(app, 'POST', `/wms/coldchain/alarm-policies/${p1.id}/activate`, scoped, { expectedVersion: 0 })).statusCode).toBe(403);
    const res = await Promise.all([
      ...Array.from({ length: 5 }, () => call(app, 'POST', `/wms/coldchain/alarm-policies/${p1.id}/activate`, checker, { expectedVersion: 0, reference: 'SOP-CC-7' })),
      ...Array.from({ length: 5 }, () => call(app, 'POST', `/wms/coldchain/alarm-policies/${p2.id}/activate`, checker, { expectedVersion: 0, reference: 'SOP-CC-7' })),
    ]);
    expect(res.filter((x) => x.statusCode >= 500)).toHaveLength(0);
    expect(res.filter((x) => x.statusCode === 200).length).toBeGreaterThanOrEqual(1);
    expect(res.filter((x) => x.statusCode === 200).length).toBeLessThanOrEqual(2);
    expect(await db().wmsColdAlarmPolicy.count({ where: { scopeKey: zoneId, status: 'ACTIVE' } })).toBe(1);
    const active = await db().wmsColdAlarmPolicy.findFirstOrThrow({ where: { scopeKey: zoneId, status: 'ACTIVE' } });
    const limits = await app.diContainer.resolve('coldExcursions').limits({ warehouseId: W, zoneId });
    expect(limits?.policyId).toBe(active.id);
    expect(limits?.holdAfterMin).toBe(45);
    expect((await call(app, 'PATCH', `/wms/coldchain/alarm-policies/${active.id}`, manager, { expectedVersion: active.version, name: 'Edited' })).statusCode).toBe(409);
    expect((await call(app, 'POST', `/wms/coldchain/alarm-policies/${active.id}/retire`, scoped, { expectedVersion: active.version, reason: 'Room decommissioned' })).statusCode).toBe(403);
    const retired = await call(app, 'POST', `/wms/coldchain/alarm-policies/${active.id}/retire`, checker, { expectedVersion: active.version, reason: 'Room decommissioned' });
    expect(retired.statusCode, retired.body).toBe(200);

    // Revoked key: ingest refused; a second revoke is a conflict.
    expect((await call(app, 'POST', `/wms/coldchain/keys/${kid}/revoke`, manager, { reason: 'Gateway replaced' })).statusCode).toBe(200);
    expect(errorOf(await call(app, 'POST', `/wms/coldchain/keys/${kid}/revoke`, manager, { reason: 'Gateway replaced' })).details?.reason).toBe('ALREADY_REVOKED');
    expect((await ingest([{ sensor: `S1-${TAG}`, at: minsAgo(1), tempC: 5 }])).statusCode).toBe(401);
  });

  it('manual reading, qualification, calibration, calendar, asset KPIs', async () => {
    const m = await call(app, 'POST', `/wms/coldchain/devices/${sensorId}/readings`, manager, { at: minsAgo(1), tempC: 5.2, reason: 'Logger offline, reading from thermometer' });
    expect(m.statusCode, m.body).toBe(201);
    const again = await call(app, 'POST', `/wms/coldchain/devices/${sensorId}/readings`, manager, { at: data<{ at: string }>(m).at, tempC: 5.2, reason: 'Logger offline, reading from thermometer' });
    expect(errorOf(again).details?.reason).toBe('DUPLICATE_READING');
    const today = new Date().toISOString().slice(0, 10);
    const soon = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
    expect(
      (await call(app, 'POST', '/wms/coldchain/qualifications', manager, { warehouseId: W, zoneId, kind: 'MAPPING', performedAt: today, validUntil: soon, result: 'PASS' })).statusCode,
    ).toBe(201);
    expect((await call(app, 'POST', '/wms/coldchain/calibrations', manager, { deviceId: sensorId, calibratedAt: today, validUntil: soon, certificateNo: 'CAL-77' })).statusCode).toBe(201);
    const cal = data<{ type: string }[]>(await call(app, 'GET', `/wms/coldchain/calendar?warehouseId=${W}&from=${today}&to=${soon}`, viewer));
    expect(cal.map((x) => x.type).sort()).toEqual(['QUALIFICATION_MAPPING', 'SENSOR_CALIBRATION']);
    const reg = await call(app, 'GET', `/wms/coldchain/calibrations/register.csv?warehouseId=${W}`, viewer);
    expect(reg.body).toContain(`S1-${TAG}`);
    const kpis = data<{ byKind: Record<string, unknown>; coolant: { conditioned: number } }>(await call(app, 'GET', `/wms/coldchain/assets/kpis?warehouseId=${W}`, viewer));
    expect(kpis.coolant.conditioned).toBe(0);
    expect(errorOf(await call(app, 'POST', '/wms/coldchain/assets/condition', manager, { warehouseId: W, tags: ['NO-SUCH-PACK'] })).details?.reason).toBe('COOLANT_REFUSED');
  });

  it('D-78 C22: room humidity (newest reading), capacity and occupancy on the dashboard and the room', async () => {
    const m = await call(app, 'POST', `/wms/coldchain/devices/${sensorId}/readings`, manager, { at: minsAgo(0.5), tempC: 5, humidity: 61.5, reason: 'Hygrometer check at the door' });
    expect(m.statusCode, m.body).toBe(201);
    interface Facts { humidityPct: number | null; capacity: { units: number }; occupancy: { units: number; pct: number | null } }
    const capacity = (await db().wmsBin.aggregate({ where: { zoneId }, _sum: { maxUnits: true } }))._sum.maxUnits ?? 0;
    const dash = data<{ rooms: (Facts & { zoneId: string })[] }>(await call(app, 'GET', `/wms/coldchain/dashboard?warehouseId=${W}`, viewer));
    const room = dash.rooms.find((r) => r.zoneId === zoneId);
    expect(room).toMatchObject({ humidityPct: 61.5, capacity: { units: capacity } });
    expect(room?.occupancy.units).toBeGreaterThanOrEqual(0);
    expect(room?.occupancy.pct === null).toBe(capacity === 0);
    const one = data<Facts & { series: { humidityPct: number | null }[] }>(await call(app, 'GET', `/wms/coldchain/rooms/${zoneId}?warehouseId=${W}&window=6h`, viewer));
    expect(one).toMatchObject({ humidityPct: 61.5, capacity: { units: capacity }, occupancy: { units: room?.occupancy.units } });
    expect(one.series.some((x) => x.humidityPct === 61.5)).toBe(true);
  });
});
