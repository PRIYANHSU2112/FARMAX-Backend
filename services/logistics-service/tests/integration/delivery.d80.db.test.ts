import { randomInt, randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, deliver } from './harness.js';

/**
 * D-80 P1: logistics copies of warehouses + PIN coverage (lanes are built from them in phase 3)
 * and the All-India PIN centroid import (admin corrections survive a re-import).
 */
let app: FastifyInstance;
const warehouses: string[] = [];
const pins: string[] = [];
const pin = () => {
  const p = String(randomInt(900_000, 999_999));
  pins.push(p);
  return p;
};
const warehouse = (o: Record<string, unknown> = {}) => ({
  warehouseId: randomUUID(),
  version: 1,
  code: `IT-${randomUUID().slice(0, 6)}`,
  name: 'IT Depot',
  type: 'DEPOT',
  status: 'ACTIVE',
  parentWarehouseId: null,
  addressLine: 'Plot 1',
  city: 'Tanuku',
  district: 'West Godavari',
  stateCode: '37',
  pinCode: '534211',
  latitude: '16.757000',
  longitude: '81.681000',
  temperatureClasses: ['AMB'],
  isAllocatable: true,
  priority: 100,
  deleted: false,
  ...o,
});

describe.skipIf(DB_URL === undefined)('D-80 P1 logistics delivery data', () => {
  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    const db = app.diContainer.resolve('db');
    await db.lgxWarehouseCoverage.deleteMany({ where: { warehouseId: { in: warehouses } } });
    await db.lgxWarehouse.deleteMany({ where: { warehouseId: { in: warehouses } } });
    await db.lgxPincodeGeo.deleteMany({ where: { pinCode: { in: pins } } });
    await app.close();
  });

  const row = (warehouseId: string) =>
    app.diContainer.resolve('db').lgxWarehouse.findUnique({ where: { warehouseId } });
  const coverage = async (warehouseId: string) =>
    (
      await app.diContainer
        .resolve('db')
        .lgxWarehouseCoverage.findMany({ where: { warehouseId }, orderBy: { pinCode: 'asc' } })
    ).map((c) => c.pinCode);

  it('copies warehouses by version and replaces coverage only with a newer coverage version', async () => {
    const w = warehouse({ servesAllPins: true, allPinsPriority: 800 });
    warehouses.push(w.warehouseId);
    await deliver(app, 'warehouse.upserted.v1', w);
    await deliver(app, 'warehouse.upserted.v1', { ...w, version: 3, status: 'LIMITED' });
    await deliver(app, 'warehouse.upserted.v1', { ...w, version: 2, name: 'late' });
    expect(await row(w.warehouseId)).toMatchObject({
      name: 'IT Depot',
      status: 'LIMITED',
      servesAllPins: true,
      allPinsPriority: 800,
      sourceVersion: 3,
    });
    const [p1, p2] = [pin(), pin()].sort() as [string, string];
    const cover = (v: number, list: string[]) =>
      deliver(app, 'warehouse.coverage_replaced.v1', {
        warehouseId: w.warehouseId,
        coverageVersion: v,
        entries: list.map((pinCode) => ({ pinCode, priority: 1 })),
      });
    await cover(2, [p1, p2]);
    await cover(1, [p1]);
    expect(await coverage(w.warehouseId)).toEqual([p1, p2]);
    await cover(3, [p2]);
    expect(await coverage(w.warehouseId)).toEqual([p2]);
    await deliver(app, 'warehouse.upserted.v1', { ...w, version: 4, deleted: true });
    expect(await row(w.warehouseId)).toBeNull();
    expect(await coverage(w.warehouseId)).toEqual([]);
  });

  it('coverage that overtakes its warehouse fails so the inbox retries it', async () => {
    await expect(
      deliver(app, 'warehouse.coverage_replaced.v1', {
        warehouseId: randomUUID(),
        coverageVersion: 1,
        entries: [{ pinCode: pin(), priority: 1 }],
      }),
    ).rejects.toThrow(/not projected yet/);
  });

  it('imports PIN centroids; a re-import never overwrites an admin correction', async () => {
    const svc = app.diContainer.resolve('deliveryRatesService');
    const db = app.diContainer.resolve('db');
    const [a, b] = [pin(), pin()];
    const first = await svc.importGeo([
      { pinCode: a, lat: 16.7, lng: 81.1, district: 'ELURU', stateCode: '37' },
      { pinCode: b, lat: null, lng: null, district: 'ELURU', stateCode: '37' },
    ]);
    expect(first).toMatchObject({ rows: 2, upserted: 2, keptAdmin: 0 });
    expect(first.withoutCoordinates).toBeGreaterThanOrEqual(1);
    await db.lgxPincodeGeo.update({ where: { pinCode: a }, data: { source: 'ADMIN' } });
    const again = await svc.importGeo([
      { pinCode: a, lat: 10, lng: 80, district: 'X', stateCode: '33' },
      { pinCode: b, lat: 16.8, lng: 81.2, district: 'ELURU', stateCode: '37' },
    ]);
    expect(again).toMatchObject({ rows: 2, upserted: 1, keptAdmin: 1 });
    const geo = await db.lgxPincodeGeo.findMany({
      where: { pinCode: { in: [a, b] } },
      orderBy: { pinCode: 'asc' },
    });
    const byPin = new Map(geo.map((g) => [g.pinCode, g]));
    expect(Number(byPin.get(a)?.latitude)).toBe(16.7);
    expect(byPin.get(a)?.stateCode).toBe('37');
    expect(Number(byPin.get(b)?.latitude)).toBe(16.8);
  });
});
