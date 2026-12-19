import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DB_URL,
  buildTestApp,
  call,
  data,
  deliver,
  levelOf,
  newWarehouse,
  randomPin,
  receive,
  staff,
} from './harness.js';

/** D-80 P5: warehouses are chosen by FarmX's delivery cost once rates + lanes are published. */
interface Shipment {
  warehouseId: string;
  temperatureGroup: string;
  roadKm: number | null;
  deliveryDays: number | null;
  costPaise: number | null;
  lines: { variantId: string; qty: number }[];
}
interface Plan {
  fulfillable: boolean;
  split: boolean;
  allocations: { warehouseId: string; variantId: string; qty: number }[];
  shipments: Shipment[];
  shortfall: { variantId: string; available: number }[];
}

const VERSION = 900_000;
/** Small truck only: ₹1,000 a day over 10 drops + ₹5 per km, up to 500 kg. */
const rates = {
  version: VERSION,
  settings: {
    minFeePaise: 4_900,
    warehouseMinFeePaise: {},
    volumetricDivisor: 5_000_000,
    bulkKg: 5_000,
    defaultGrams: 1_000,
    defaultGramsByCategory: {},
    fuel: { basePaise: 9_000, stepPaise: 300, stepBp: 200, currentPaise: null },
    failedDeliveryBp: 6_000,
    handlingPaise: 3_000,
    latePenaltyPaise: 100_000,
    roadFactorBp: 13_000,
    baseDeliveryDays: 2,
    kmPerExtraDay: 100,
  },
  vehicleTypes: [
    {
      code: 'SMALL_TRUCK',
      name: 'Small truck',
      maxGrams: 500_000,
      maxKm: null,
      coldCapable: true,
      isCourier: false,
      warehouseIds: null,
    },
  ],
  cards: ['NORMAL', 'COLD'].map((kind) => ({
    vehicleCode: 'SMALL_TRUCK',
    warehouseId: null,
    kind,
    basePaise: 10_000,
    includedGrams: 0,
    perKmPaise: 1_000,
    routeShareBp: 10_000,
    perExtraKgPaise: 100,
    distanceBands: [],
  })),
  courier: [],
  bulk: [],
  costs: [
    {
      vehicleCode: 'SMALL_TRUCK',
      warehouseId: null,
      perKmPaise: 500,
      driverPaise: 100_000,
      helperPaise: 0,
      tollsPaise: 0,
      routeKm: 80,
      drops: 10,
    },
  ],
};

describe.skipIf(DB_URL === undefined)('D-80 P5 lowest-cost sourcing', () => {
  let app: FastifyInstance;
  const boss = staff('inventory.view', 'inventory.receive');
  const pin = randomPin();
  const ids: string[] = [];
  const variants: string[] = [];
  let before: unknown;
  let seq = Date.now();

  const variant = async (grams: number, temperatureClass = 'AMB') => {
    const variantId = randomUUID();
    variants.push(variantId);
    await deliver(app, 'product.variant_created.v1', {
      variantId,
      productId: randomUUID(),
      sku: `IT-${variantId.slice(0, 8)}`,
      productName: 'IT product',
      variantName: 'P5',
      temperatureClass,
      weightGrams: grams,
      isActive: true,
      version: 1,
    });
    return variantId;
  };
  const warehouse = async (
    km: number,
    o: { hasColdChain?: boolean; days?: number; stateCode?: string; gstin?: string } = {},
  ) => {
    const id = await newWarehouse(app, boss, pin, { ...o, priority: 100 });
    ids.push(id);
    await deliver(app, 'logistics.delivery_lanes_changed.v1', {
      warehouseId: id,
      laneVersion: 1,
      chunk: 1,
      of: 1,
      lanes: [
        {
          pinCode: pin,
          roadKm: km,
          deliveryDays: o.days ?? 2,
          outOfRoutePaise: 0,
          estimated: false,
        },
      ],
    });
    return id;
  };
  const route = (strategy: string, throttles: object[] = []) =>
    deliver(app, 'warehouse.routing_rules_replaced.v1', {
      version: (seq += 1),
      rules: [],
      fallback: { strategy, nodeIds: [], centralWarehouseId: null },
      throttles,
    });
  const body = (lines: [string, number][]) => ({
    pinCode: pin,
    lines: lines.map(([variantId, qty]) => ({ variantId, qty })),
  });
  const check = async (...lines: [string, number][]) => {
    const res = await call(app, 'POST', '/internal/inventory/availability', {
      internal: true,
      payload: body(lines),
    });
    expect(res.statusCode, res.body).toBe(200);
    return data<Plan>(res);
  };
  const at = (p: Pick<Plan, 'allocations'>) =>
    Object.fromEntries(p.allocations.map((x) => [x.variantId, x.warehouseId]));

  beforeAll(async () => {
    app = await buildTestApp();
    before = await app.diContainer.resolve('settingsRepository').raw('routing.snapshot');
    await deliver(app, 'logistics.delivery_rates_published.v1', {
      version: VERSION,
      publishedAt: new Date().toISOString(),
      rates,
    });
    await route('LOWEST_COST');
  });
  afterAll(async () => {
    const db = app.diContainer.resolve('db');
    await db.inventoryDeliveryRates.deleteMany({ where: { version: VERSION } });
    await db.inventoryDeliveryLane.deleteMany({ where: { warehouseId: { in: ids } } });
    await db.stockReservation.deleteMany({
      where: { lines: { some: { warehouseId: { in: ids } } } },
    });
    await app.diContainer.resolve('runInTransaction')((tx) =>
      app.diContainer.resolve('settingsRepository').setRaw(tx, 'routing.snapshot', before, null),
    );
    await db.warehouse.deleteMany({ where: { id: { in: ids } } });
    await app.close();
  });

  it('PDF case: W1 has A, W2 has A + B, W3 has C → W2 + W3, two shipments with their cost', async () => {
    const [A, B, C] = [await variant(10_000), await variant(4_000), await variant(4_000)];
    const [w1, w2, w3] = [await warehouse(10), await warehouse(15), await warehouse(45)];
    await receive(app, boss, w1, [{ variantId: A, qty: 5 }]);
    await receive(app, boss, w2, [
      { variantId: A, qty: 5 },
      { variantId: B, qty: 5 },
    ]);
    await receive(app, boss, w3, [{ variantId: C, qty: 5 }]);

    const plan = await check([A, 1], [B, 1], [C, 1]);
    expect(at(plan)).toEqual({ [A]: w2, [B]: w2, [C]: w3 });
    // ₹1,000 ÷ 10 drops + km × ₹5
    expect(plan.shipments).toMatchObject([
      {
        warehouseId: w2,
        temperatureGroup: 'NORMAL',
        roadKm: 15,
        deliveryDays: 2,
        costPaise: 17_500,
      },
      { warehouseId: w3, temperatureGroup: 'NORMAL', roadKm: 45, costPaise: 32_500 },
    ]);

    // The hold keeps the same plan, and a replay returns it again.
    const idem = `rsv-${randomUUID()}`;
    const payload = {
      orderRef: randomUUID(),
      ...body([
        [A, 1],
        [B, 1],
        [C, 1],
      ]),
    };
    const reserve = () =>
      call(app, 'POST', '/internal/inventory/reservations', { internal: true, idem, payload });
    for (const status of [201, 200]) {
      const res = await reserve();
      expect(res.statusCode, res.body).toBe(status);
      expect(data<{ plannedShipments: Shipment[] }>(res).plannedShipments).toEqual(plan.shipments);
    }

    // A paused warehouse is never used, even when the plan gets dearer.
    await route('LOWEST_COST', [
      { warehouseId: w2, paused: true, maxOrdersPerDay: null, capReached: false },
    ]);
    expect(at(await check([A, 1]))).toEqual({ [A]: w1 });
    const short = await check([B, 1]);
    expect(short).toMatchObject({
      fulfillable: false,
      shortfall: [{ variantId: B, available: 0 }],
    });
    await route('LOWEST_COST');
  });

  it('P7: a nearer depot of another state ships when it has its own GSTIN, not without', async () => {
    const A = await variant(5_000);
    const central = await warehouse(60);
    const noGstin = await warehouse(5, { stateCode: '36' });
    const depot = await warehouse(8, { stateCode: '36', gstin: '36ABCDE1234F1Z7' });
    for (const w of [central, noGstin, depot])
      await receive(app, boss, w, [{ variantId: A, qty: 2 }]);
    const plan = async (qty: number) => {
      const res = await call(app, 'POST', '/internal/inventory/availability', {
        internal: true,
        payload: { ...body([[A, qty]]), sellerStateCode: '37' },
      });
      expect(res.statusCode, res.body).toBe(200);
      return data<Plan>(res);
    };
    expect(at(await plan(2))).toEqual({ [A]: depot });
    const both = await plan(4);
    expect(new Set(both.allocations.map((x) => x.warehouseId))).toEqual(new Set([depot, central]));
    expect((await plan(5)).shortfall).toEqual([expect.objectContaining({ available: 4 })]);
  });

  it('cold and normal items are planned apart; a slower cheap warehouse loses', async () => {
    const [F, V] = [await variant(5_000), await variant(200, 'CC_REF')];
    const dry = await warehouse(5);
    const cold = await warehouse(30, { hasColdChain: true });
    const slow = await warehouse(1, { days: 6 });
    await receive(app, boss, dry, [{ variantId: F, qty: 5 }]);
    await receive(app, boss, cold, [
      { variantId: F, qty: 5 },
      { variantId: V, qty: 5 },
    ]);
    await receive(app, boss, slow, [{ variantId: F, qty: 5 }]);
    const plan = await check([F, 1], [V, 1]);
    expect(at(plan)).toEqual({ [F]: dry, [V]: cold });
    expect(plan.shipments.map((s) => s.temperatureGroup).sort()).toEqual(['COLD', 'NORMAL']);
  });

  it('an admin fallback other than lowest cost keeps its own order', async () => {
    const A = await variant(1_000);
    const [far, near] = [await warehouse(80), await warehouse(3)];
    await app.diContainer
      .resolve('db')
      .warehouse.update({ where: { id: far }, data: { priority: 1 } });
    await receive(app, boss, far, [{ variantId: A, qty: 5 }]);
    await receive(app, boss, near, [{ variantId: A, qty: 5 }]);
    expect(at(await check([A, 1]))).toEqual({ [A]: near });
    await route('CENTRAL');
    await deliver(app, 'warehouse.coverage_replaced.v1', {
      warehouseId: far,
      coverageVersion: 2,
      entries: [{ pinCode: pin, priority: 1 }],
    });
    expect(at(await check([A, 1]))).toEqual({ [A]: far });
    await route('LOWEST_COST');
  });

  it('ten buyers race for the last unit: one gets it, the rest see the shortfall', async () => {
    const A = await variant(1_000);
    const w = await warehouse(7);
    await receive(app, boss, w, [{ variantId: A, qty: 1 }]);
    const res = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', '/internal/inventory/reservations', {
          internal: true,
          idem: `rsv-${randomUUID()}`,
          payload: { orderRef: randomUUID(), ...body([[A, 1]]) },
        }),
      ),
    );
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, ...Array<number>(9).fill(409)]);
    expect((await levelOf(app, w, A)).reserved).toBe(1);
  });

  it('late and repeated lane chunks never undo a newer lane set', async () => {
    const w = await warehouse(50);
    const lanes = (laneVersion: number, chunk: number, pinCode: string, roadKm: number) =>
      deliver(app, 'logistics.delivery_lanes_changed.v1', {
        warehouseId: w,
        laneVersion,
        chunk,
        of: 2,
        lanes: [{ pinCode, roadKm, deliveryDays: 2, outOfRoutePaise: 0, estimated: false }],
      });
    const other = randomPin();
    await Promise.all([lanes(3, 2, other, 9), lanes(3, 2, other, 9), lanes(3, 1, pin, 20)]);
    await lanes(2, 1, pin, 99);
    const row = await app.diContainer
      .resolve('db')
      .inventoryDeliveryLane.findMany({ where: { warehouseId: w }, orderBy: { roadKm: 'asc' } });
    expect(row.map((r) => [r.pinCode, Number(r.roadKm), r.laneVersion])).toEqual([
      [other, 9, 3],
      [pin, 20, 3],
    ]);
  });
});
