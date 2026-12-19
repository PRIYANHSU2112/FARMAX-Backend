import { randomUUID } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  DB_URL,
  address,
  app,
  buyerWithCart,
  call,
  checkout,
  data,
  deliver,
  inventory,
  orderRow,
  reason,
  startOrdersApp,
  variant,
  wallet,
} from './orders.harness.js';

/**
 * D-80 P1: the order-service warehouse read model (fee warehouse + seller state, from
 * `warehouse.upserted.v1`) and the variant weight / pack-size backfill.
 */
const warehouse = (o: Record<string, unknown> = {}) => ({
  warehouseId: randomUUID(),
  version: 1,
  code: `IT-${randomUUID().slice(0, 6)}`,
  name: 'IT Central',
  type: 'MOTHER',
  status: 'ACTIVE',
  parentWarehouseId: null,
  addressLine: 'Plot 1',
  city: 'Eluru',
  district: 'Eluru',
  stateCode: '37',
  pinCode: '534001',
  latitude: '16.710700',
  longitude: '81.095200',
  temperatureClasses: ['AMB', 'CC_REF'],
  isAllocatable: true,
  priority: 100,
  deleted: false,
  servesAllPins: true,
  allPinsPriority: 900,
  gstin: '37ABCDE1234F1Z5',
  ...o,
});

/** Bike: base ₹40, ₹10/km, ₹30 per kg (nothing included). Variant weight unknown → 1 kg default. */
const bikeRates = (version: number, basePaise = 4_000) => ({
  version,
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
    latePenaltyPaise: 10_000,
    roadFactorBp: 13_000,
    baseDeliveryDays: 2,
    kmPerExtraDay: 100,
  },
  vehicleTypes: [
    {
      code: 'BIKE',
      name: 'Bike',
      maxGrams: 20_000,
      maxKm: 30,
      coldCapable: false,
      isCourier: false,
      warehouseIds: null,
    },
  ],
  cards: [
    {
      vehicleCode: 'BIKE',
      warehouseId: null,
      kind: 'NORMAL',
      basePaise,
      includedGrams: 0,
      perKmPaise: 1_000,
      routeShareBp: 10_000,
      perExtraKgPaise: 3_000,
      distanceBands: [],
    },
  ],
  courier: [],
  bulk: [],
  costs: [
    {
      vehicleCode: 'BIKE',
      warehouseId: null,
      perKmPaise: 300,
      driverPaise: 60_000,
      helperPaise: 0,
      tollsPaise: 0,
      routeKm: 80,
      drops: 20,
    },
  ],
});

describe.skipIf(DB_URL === undefined)('D-80 P1 order-service delivery data', () => {
  const warehouses: string[] = [];
  const variants: string[] = [];
  const find = async (id: string) =>
    (await app.diContainer.resolve('projectionsService').warehouses()).find(
      (w) => w.warehouseId === id,
    );

  beforeAll(async () => {
    await startOrdersApp();
  });
  afterAll(async () => {
    const db = app.diContainer.resolve('db');
    await db.orderWarehouse.deleteMany({ where: { warehouseId: { in: warehouses } } });
    await db.orderVariantProjection.deleteMany({ where: { variantId: { in: variants } } });
    await app.close();
  });

  it('projects warehouses by version: location, cold chain, gstin, serves-all; delete removes', async () => {
    const w = warehouse();
    warehouses.push(w.warehouseId);
    await deliver('warehouse.upserted.v1', w);
    await deliver('warehouse.upserted.v1', { ...w, name: 'duplicate' });
    await deliver('warehouse.upserted.v1', { ...w, version: 3, status: 'LIMITED' });
    await deliver('warehouse.upserted.v1', { ...w, version: 2, name: 'late' });
    expect(await find(w.warehouseId)).toMatchObject({
      name: 'IT Central',
      status: 'LIMITED',
      stateCode: '37',
      gstin: '37ABCDE1234F1Z5',
      lat: 16.7107,
      lng: 81.0952,
      hasColdChain: true,
      servesAllPins: true,
      allPinsPriority: 900,
    });
    await deliver('warehouse.upserted.v1', { ...w, version: 4, deleted: true });
    expect(await find(w.warehouseId)).toBeUndefined();
  });

  it('an event from before D-80 (no new fields) projects as a PIN-coverage-only warehouse', async () => {
    const old: Record<string, unknown> & { warehouseId: string } = warehouse({
      temperatureClasses: ['AMB'],
      latitude: null,
      longitude: null,
    });
    delete old.servesAllPins;
    delete old.allPinsPriority;
    delete old.gstin;
    warehouses.push(old.warehouseId);
    await deliver('warehouse.upserted.v1', old);
    expect(await find(old.warehouseId)).toMatchObject({
      servesAllPins: false,
      allPinsPriority: 900,
      gstin: null,
      lat: null,
      hasColdChain: false,
    });
  });

  it('backfill: pages variant ids by keyset and skips rows whose facts are newer', async () => {
    const db = app.diContainer.resolve('db');
    const repo = app.diContainer.resolve('projectionsRepository');
    const [a, b] = [randomUUID(), randomUUID()].sort() as [string, string];
    variants.push(a, b);
    await db.orderVariantProjection.createMany({
      data: [
        { variantId: a, factsVersion: 1n },
        { variantId: b, factsVersion: 5n },
      ],
    });
    const dims = { weightGrams: 1200, lengthMm: 100, widthMm: 80, heightMm: 60 };
    expect(
      await repo.setShipping([
        { variantId: a, ...dims, version: 2 },
        { variantId: b, ...dims, version: 3 },
      ]),
    ).toBe(1);
    const rows = await db.orderVariantProjection.findMany({
      where: { variantId: { in: [a, b] } },
      orderBy: { variantId: 'asc' },
      select: { weightGrams: true, heightMm: true },
    });
    expect(rows).toEqual([
      { weightGrams: 1200, heightMm: 60 },
      { weightGrams: null, heightMm: null },
    ]);
    const all = await repo.variantIdsAfter(null, 10_000);
    expect(all).toEqual([...all].sort());
    const i = all.indexOf(a);
    expect(await repo.variantIdsAfter(a, 1)).toEqual([all[i + 1]]);
  });
});

interface CartView {
  cartVersion: number;
  lines: { variantId: string; availableAtPin: number | null }[];
  notices: { code: string; variantId: string; limit?: number }[];
  summary: { checkoutBlocked: boolean };
  delivery: {
    addressId: string | null;
    pinCode: string | null;
    source: string | null;
    stockCheck: string;
    message: string | null;
  } | null;
  pricing: {
    bill: { billing: { placeOfSupply: string }; invoice: { interState: boolean } };
  } | null;
}

/** D-80 P2: stock at the delivery PIN in the cart, and the address state as place of supply. */
describe.skipIf(DB_URL === undefined)('D-80 P2 cart stock at the PIN + place of supply', () => {
  const reset = () => {
    inventory.atPin = 'ok';
    inventory.mode = 'ok';
    address.stateCode = '37';
    address.down = false;
  };
  beforeAll(async () => {
    await startOrdersApp();
    reset();
  });
  afterEach(reset);
  afterAll(async () => {
    await app.close();
  });

  const cartOf = async (
    b: { user: string; farmId: string; addressId: string },
    withAddress = true,
  ) =>
    data<CartView>(
      await call(
        'GET',
        `/cart?farmId=${b.farmId}${withAddress ? `&addressId=${b.addressId}` : ''}`,
        { user: b.user },
      ),
    );

  it('checks stock at the address PIN, from seller-state warehouses only', async () => {
    const b = await buyerWithCart(2);
    const c = await cartOf(b);
    expect(c.delivery).toEqual({
      addressId: b.addressId,
      pinCode: '534211',
      stateCode: '37',
      source: 'ADDRESS',
      stockCheck: 'OK',
      deliveries: expect.any(Array) as unknown,
      message: null,
    });
    expect(inventory.lastAvailability).toEqual({ pinCode: '534211', sellerStateCode: '37' });
    expect(c.summary.checkoutBlocked).toBe(false);
    expect(c.lines[0]?.availableAtPin).toBeNull();
  });

  it('short at the PIN: "Only N available at your location" blocks checkout', async () => {
    inventory.atPin = 'short';
    const c = await cartOf(await buyerWithCart(2));
    expect(c.delivery?.stockCheck).toBe('SHORT');
    expect(c.lines[0]?.availableAtPin).toBe(1);
    expect(c.notices).toContainEqual(
      expect.objectContaining({ code: 'LOW_STOCK_AT_PIN', variantId: variant, limit: 1 }),
    );
    expect(c.summary.checkoutBlocked).toBe(true);
  });

  it('a PIN no seller-state warehouse serves: every line 0, blocked', async () => {
    inventory.atPin = 'unserviceable';
    const c = await cartOf(await buyerWithCart(2));
    expect(c.delivery?.stockCheck).toBe('NOT_SERVICEABLE');
    expect(c.delivery?.message).toMatch(/534211/);
    expect(c.lines[0]?.availableAtPin).toBe(0);
    expect(c.summary.checkoutBlocked).toBe(true);
  });

  it('a slow inventory never blocks: UNKNOWN with a message', async () => {
    inventory.atPin = 'slow';
    const c = await cartOf(await buyerWithCart(2));
    expect(c.delivery?.stockCheck).toBe('UNKNOWN');
    expect(c.delivery?.message).toMatch(/checked again/);
    expect(c.summary.checkoutBlocked).toBe(false);
    expect(c.pricing).not.toBeNull();
  });

  it('address unreachable: the farm PIN is used, with a message', async () => {
    address.down = true;
    const c = await cartOf(await buyerWithCart(2));
    expect(c.delivery).toMatchObject({ addressId: null, source: 'FARM', pinCode: '534211' });
    expect(c.delivery?.message).toMatch(/farm PIN/);
  });

  it('place of supply = delivery address: AP farm, Telangana address → IGST in cart, preview, order', async () => {
    address.stateCode = 'TS';
    const b = await buyerWithCart(2);
    const c = await cartOf(b);
    expect(c.pricing?.bill.billing.placeOfSupply).toBe('36');
    expect(c.pricing?.bill.invoice.interState).toBe(true);
    expect((await cartOf(b, false)).pricing?.bill.invoice.interState).toBe(false);
    const preview = await call('POST', '/orders/preview', {
      user: b.user,
      payload: {
        farmId: b.farmId,
        lines: [{ variantId: variant, qty: 2 }],
        billToGst: false,
        addressId: b.addressId,
      },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(data<{ invoice: { interState: boolean } }>(preview).invoice.interState).toBe(true);
    const res = await checkout({ ...b, cartVersion: c.cartVersion });
    expect(res.statusCode, res.body).toBe(201);
    const row = await orderRow(data<{ order: { id: string } }>(res).order.id);
    // The test variant is 0% GST (feed): the frozen trace carries the supply type.
    expect((row.priceTrace as { invoice: { interState: boolean } }).invoice.interState).toBe(true);
  });
});

describe.skipIf(DB_URL === undefined)('D-80 P3 delivery fee engine (order-service)', () => {
  const W = randomUUID();
  const others: string[] = [];
  let V = 0;
  const publish = (version: number, basePaise?: number) =>
    deliver('logistics.delivery_rates_published.v1', {
      version,
      publishedAt: new Date().toISOString(),
      rates: bikeRates(version, basePaise),
    });
  const lane = (pinCode: string, roadKm = 10) => ({
    pinCode,
    roadKm,
    deliveryDays: 2,
    outOfRoutePaise: 0,
    estimated: false,
  });
  const chunk = (
    warehouseId: string,
    laneVersion: number,
    c: number,
    of: number,
    lanes: object[],
  ) =>
    deliver('logistics.delivery_lanes_changed.v1', {
      warehouseId,
      laneVersion,
      chunk: c,
      of,
      lanes,
    });
  const db = () => app.diContainer.resolve('db');
  const lanesOf = async (warehouseId: string) =>
    (
      await db().orderDeliveryLane.findMany({ where: { warehouseId }, orderBy: { pinCode: 'asc' } })
    ).map((l) => l.pinCode);

  beforeAll(async () => {
    await startOrdersApp({ DELIVERY_ENGINE_ENABLED: '1' });
    inventory.atPin = 'ok';
    inventory.mode = 'ok';
    address.stateCode = '37';
    // Shared read models: start from a known state (only this file writes them).
    await db().orderDeliveryRates.deleteMany({});
    await db().orderDeliveryLane.deleteMany({ where: { pinCode: '534211' } });
    await deliver('warehouse.upserted.v1', warehouse({ warehouseId: W, servesAllPins: false }));
    await chunk(W, 1, 1, 1, [lane('534211')]);
    V = 100 + Math.floor(Math.random() * 1_000);
    await publish(V);
  });
  afterAll(async () => {
    const ids = [W, ...others];
    await db().orderDeliveryLane.deleteMany({ where: { warehouseId: { in: ids } } });
    await db().orderDeliveryLaneChunk.deleteMany({ where: { warehouseId: { in: ids } } });
    await db().orderWarehouse.deleteMany({ where: { warehouseId: { in: ids } } });
    await db().orderDeliveryRates.deleteMany({});
    await app.close();
  });

  it('lane chunks: any order, repeats ignored, stale versions never resurrect a removed PIN', async () => {
    const w = randomUUID();
    others.push(w);
    await deliver('warehouse.upserted.v1', warehouse({ warehouseId: w, status: 'LIMITED' }));
    const [x, y] = ['500001', '500002'];
    await chunk(w, 1, 2, 2, [lane(x)]);
    await chunk(w, 1, 2, 2, [lane(x)]); // repeat of chunk 2 must not complete version 1
    expect(
      (await db().orderWarehouse.findUnique({ where: { warehouseId: w } }))?.completeLaneVersion,
    ).toBe(0);
    await chunk(w, 1, 1, 2, [lane(y)]);
    expect(
      (await db().orderWarehouse.findUnique({ where: { warehouseId: w } }))?.completeLaneVersion,
    ).toBe(1);
    expect(await lanesOf(w)).toEqual([x, y]);
    await chunk(w, 2, 1, 1, [lane(y, 12)]);
    expect(await lanesOf(w)).toEqual([y]);
    await chunk(w, 1, 1, 2, [lane(x)]); // late old chunk
    expect(await lanesOf(w)).toEqual([y]);
    // 10 chunks of one version at once: complete exactly once, every lane in.
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => chunk(w, 3, i + 1, 10, [lane(String(510_000 + i))])),
    );
    expect(
      (await db().orderWarehouse.findUnique({ where: { warehouseId: w } }))?.completeLaneVersion,
    ).toBe(3);
    expect((await lanesOf(w)).length).toBe(10);
    // Unknown warehouse: the inbox retries.
    await expect(chunk(randomUUID(), 1, 1, 1, [])).rejects.toThrow(/not projected yet/);
  });

  it('rates: every version kept, a repeat is a no-op', async () => {
    await publish(V);
    expect(await db().orderDeliveryRates.count({ where: { version: V } })).toBe(1);
  });

  it('cart + preview show the fee; checkout needs expectedTotal; the order keeps the breakdown, never shown raw', async () => {
    const b = await buyerWithCart(2);
    const cart = data<{
      cartVersion: number;
      delivery: { deliveries: unknown[] };
      pricing: {
        bill: {
          deliveryFee: Record<string, unknown>;
          invoice: { freight: string; finalPayable: string };
        };
      };
    }>(await call('GET', `/cart?farmId=${b.farmId}&addressId=${b.addressId}`, { user: b.user }));
    // ₹40 + 10 km × ₹10 + 2 kg × ₹30 = ₹200 (+18 % GST = ₹36)
    expect(cart.pricing.bill.deliveryFee).toMatchObject({
      status: 'OK',
      vehicle: 'BIKE',
      fullFee: '200.00',
      payable: '200.00',
      failedDelivery: { percent: 60, charge: '120.00' },
      rateVersion: V,
      distanceKm: 10,
      weightEstimated: true,
    });
    expect(cart.pricing.bill.invoice.freight).toBe('200.00');
    expect(cart.pricing.bill.invoice.finalPayable).toBe('436.00');

    // P5: two deliveries (earliest first), one fee, no FarmX cost, km or warehouse.
    const day = (n: number) =>
      new Date(Date.now() + 5.5 * 3_600_000 + n * 86_400_000).toISOString().slice(0, 10);
    expect(cart.delivery.deliveries).toEqual([
      { no: 1, items: [{ variantId: variant, qty: 1 }], expectedBy: day(2) },
      { no: 2, items: [{ variantId: variant, qty: 1 }], expectedBy: day(4) },
    ]);
    const missing = await checkout({ ...b, cartVersion: cart.cartVersion });
    expect(missing.statusCode).toBe(422);
    const res = await call('POST', '/orders/checkout', {
      user: b.user,
      idem: `chk-${randomUUID()}`,
      payload: {
        farmId: b.farmId,
        addressId: b.addressId,
        cartVersion: cart.cartVersion,
        billToGst: false,
        paymentMethod: 'ONLINE',
        expectedTotal: '436.00',
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = data<{ order: { id: string } }>(res).order.id;
    const row = await orderRow(id);
    expect(row.freightRateVersion).toBe(V);
    // P8: logistics trip costing reads the fee before and after discounts (before GST).
    expect(
      await app.diContainer.resolve('ordersSearchRepository').deliveryFees([id, randomUUID()]),
    ).toEqual([{ orderId: id, tierCode: null, fullFeePaise: 20_000, collectedPaise: 20_000 }]);
    const bd = row.freightBreakdown as {
      shipments: { costPaise: number | null }[];
      lines: unknown[];
    };
    // The reservation's plan, with the cost of each shipment.
    expect(bd.shipments.map((s) => s.costPaise)).toEqual([9_000, 9_000]);
    expect(bd.lines).toHaveLength(1);
    const detail = await call('GET', `/orders/${id}`, { user: b.user });
    expect(data<{ deliveryFee: { fullFee: string } }>(detail).deliveryFee.fullFee).toBe('200.00');
    expect(detail.body).not.toMatch(/shipments|costPaise|driverPaise/);
  });

  it('P7: a nearer depot in the buyer state sets the fee and the tax split; without a GSTIN it does not', async () => {
    const D = randomUUID();
    others.push(D);
    const depot = { warehouseId: D, type: 'DEPOT', stateCode: '36', servesAllPins: false };
    await deliver('warehouse.upserted.v1', warehouse({ ...depot, gstin: null }));
    await chunk(D, 1, 1, 1, [lane('534211', 4)]);
    address.stateCode = 'TS';
    try {
      const b = await buyerWithCart(2);
      const bill = async () =>
        data<{
          pricing: {
            bill: {
              billing: { sellerStateCode: string };
              invoice: { interState: boolean; freight: string };
            };
          };
        }>(await call('GET', `/cart?farmId=${b.farmId}&addressId=${b.addressId}`, { user: b.user }))
          .pricing.bill;
      // No GSTIN for Telangana: the AP warehouse (10 km) still decides, IGST.
      expect(await bill()).toMatchObject({
        billing: { sellerStateCode: '37' },
        invoice: { interState: true, freight: '200.00' },
      });
      await deliver(
        'warehouse.upserted.v1',
        warehouse({ ...depot, version: 2, gstin: '36ABCDE1234F1Z7' }),
      );
      // Depot at 4 km: ₹40 + 4 × ₹10 + 2 kg × ₹30 = ₹140, CGST + SGST.
      expect(await bill()).toMatchObject({
        billing: { sellerStateCode: '36' },
        invoice: { interState: false, freight: '140.00' },
      });
    } finally {
      address.stateCode = '37';
      await deliver('warehouse.upserted.v1', warehouse({ ...depot, version: 3, deleted: true }));
    }
  });

  it("partial cancel reprices the fee with the order's own version; invoice facts bill the lower freight", async () => {
    const b = await buyerWithCart(2);
    const res = await call('POST', '/orders/checkout', {
      user: b.user,
      idem: `chk-${randomUUID()}`,
      payload: {
        farmId: b.farmId,
        addressId: b.addressId,
        cartVersion: b.cartVersion,
        billToGst: false,
        paymentMethod: 'ONLINE',
        expectedTotal: '436.00',
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const o = data<{ order: { id: string; orderNo: string }; payment: { paymentId: string } }>(res);
    await deliver('payment.captured.v1', {
      paymentId: o.payment.paymentId,
      orderId: o.order.id,
      orderNo: o.order.orderNo,
      amountPaise: 43_600,
      currency: 'INR',
      expectedPaise: 43_600,
      method: 'upi',
      providerPaymentId: `pay_${randomUUID().slice(0, 8)}`,
    });
    await publish(V + 1, 9_000); // a newer, dearer version must not be used for this order
    const cancel = await call('POST', `/orders/${o.order.id}/cancel`, {
      user: b.user,
      idem: `cx-${randomUUID()}`,
      payload: { lines: [{ variantId: variant, qty: 1 }], reasonCode: 'FLOCK_DELAYED' },
    });
    expect(cancel.statusCode, cancel.body).toBe(200);
    const row = await orderRow(o.order.id);
    // Kept 1 kg: ₹40 + ₹100 + ₹30 = ₹170 → refund ₹100 item + ₹30 fee + ₹5.40 GST.
    const cx = await db().orderCancellation.findFirst({ where: { orderId: o.order.id } });
    expect(cx?.refundAmount.toFixed(2)).toBe('135.40');
    expect(row.freight.toFixed(2)).toBe('170.00');
    expect((row.freightBreakdown as { billed: { taxablePaise: number } }).billed.taxablePaise).toBe(
      17_000,
    );
    const { toInvoiceFacts } = await import('../../src/features/orders/orders.invoice-facts.js');
    const order = await app.diContainer.resolve('ordersRepository').find(o.order.id);
    expect(toInvoiceFacts(order!, 'upi').freight?.taxablePaise).toBe(17_000n);
  });

  it('GET /delivery/check (public): deliverable, date, starting fee for one pack, stock at the PIN', async () => {
    const r = await call('GET', `/delivery/check?pin=534211&variantId=${variant}`);
    expect(r.statusCode, r.body).toBe(200);
    // Latest version (V + 1): ₹90 + ₹100 + 1 kg × ₹30 = ₹220
    expect(data(r)).toMatchObject({
      deliverable: true,
      deliveryDays: 2,
      startingFeePaise: 22_000,
      minimumFeePaise: 4_900,
      stock: { status: 'IN_STOCK' },
    });
    const none = data<{ deliverable: boolean; startingFeePaise: number | null }>(
      await call('GET', '/delivery/check?pin=110001'),
    );
    expect(none).toMatchObject({ deliverable: false, startingFeePaise: null, stock: null });
    expect((await call('GET', '/delivery/check?pin=0123')).statusCode).toBe(422);
  });

  it('repeat / assisted orders (placeDirect) need expectedTotal while the engine is on', async () => {
    const b = await buyerWithCart(1);
    const r = await call('POST', '/internal/orders/direct', {
      internal: true,
      payload: {
        userId: b.user,
        farmId: b.farmId,
        addressId: b.addressId,
        key: `cyc-${randomUUID()}`,
        lines: [{ variantId: variant, qty: 1 }],
      },
    });
    expect(r.statusCode, r.body).toBe(422);
    expect(r.body).toContain('body.expectedTotal');
  });
});

describe.skipIf(DB_URL === undefined)('D-80 P4 + P6 delivery benefits (order-service)', () => {
  const W = randomUUID();
  const promos: string[] = [];
  const admin = () => ({ userId: randomUUID(), ip: '127.0.0.1', requestId: 'it' });
  const [maker, checker] = [admin(), admin()];
  const svc = () => app.diContainer.resolve('promotionsService');
  const db = () => app.diContainer.resolve('db');
  const offer = async (over: object = {}) => {
    const p = await svc().create(maker, {
      title: 'IT free delivery',
      kind: 'SHIPPING',
      benefitType: 'FREE_SHIPPING',
      startAt: new Date(Date.now() - 60_000),
      endAt: new Date(Date.now() + 3_600_000),
      shipMaxWeightGrams: 25_000,
      shipMaxDistanceKm: 50,
      ...over,
    });
    promos.push(p.id);
    return p;
  };
  const live = async (over: object = {}) => {
    const p = await offer(over);
    return svc().changeStatus(checker, p.id, { to: 'ACTIVE', reason: 'Approved for the test' });
  };
  const feeOf = async (b: { user: string; farmId: string; addressId: string }) =>
    data<{
      cartVersion: number;
      pricing: { bill: { deliveryFee: { payable: string; freeDeliveryGap: string | null } } };
    }>(await call('GET', `/cart?farmId=${b.farmId}&addressId=${b.addressId}`, { user: b.user }))
      .pricing.bill.deliveryFee;
  const buy = (
    b: { user: string; farmId: string; addressId: string; cartVersion: number },
    expectedTotal: string,
    idem = `chk-${randomUUID()}`,
  ) =>
    call('POST', '/orders/checkout', {
      user: b.user,
      idem,
      payload: {
        farmId: b.farmId,
        addressId: b.addressId,
        cartVersion: b.cartVersion,
        billToGst: false,
        paymentMethod: 'ONLINE',
        expectedTotal,
      },
    });
  const spent = async (id: string) =>
    (await db().promotionBudgetSpend.findFirst({ where: { promotionId: id } }))?.spent.toFixed(2);

  beforeAll(async () => {
    await startOrdersApp({ DELIVERY_ENGINE_ENABLED: '1' });
    inventory.atPin = 'ok';
    inventory.mode = 'ok';
    address.stateCode = '37';
    await db().orderDeliveryRates.deleteMany({});
    await db().orderDeliveryLane.deleteMany({ where: { pinCode: '534211' } });
    await deliver('warehouse.upserted.v1', warehouse({ warehouseId: W, servesAllPins: false }));
    await deliver('logistics.delivery_lanes_changed.v1', {
      warehouseId: W,
      laneVersion: 1,
      chunk: 1,
      of: 1,
      lanes: [
        { pinCode: '534211', roadKm: 10, deliveryDays: 2, outOfRoutePaise: 0, estimated: false },
      ],
    });
    await deliver('logistics.delivery_rates_published.v1', {
      version: 5_000,
      publishedAt: new Date().toISOString(),
      rates: bikeRates(5_000),
    });
  });
  afterEach(async () => {
    await db().promotion.updateMany({
      where: { id: { in: promos } },
      data: { status: 'ARCHIVED' },
    });
  });
  afterAll(async () => {
    await db().promotionBudgetSpend.deleteMany({ where: { promotionId: { in: promos } } });
    await db().orderDeliveryLane.deleteMany({ where: { warehouseId: W } });
    await db().orderDeliveryLaneChunk.deleteMany({ where: { warehouseId: W } });
    await db().orderWarehouse.deleteMany({ where: { warehouseId: W } });
    await db().orderDeliveryRates.deleteMany({});
    await app.close();
  });

  it('a delivery offer goes live only by a second admin; a new minimum order reaches carts at once', async () => {
    const draft = await offer();
    await expect(
      svc().changeStatus(maker, draft.id, { to: 'ACTIVE', reason: 'Self approval' }),
    ).rejects.toMatchObject({ statusCode: 403 });
    let p = await svc().changeStatus(checker, draft.id, { to: 'ACTIVE', reason: 'Approved now' });
    const b = await buyerWithCart(2); // ₹200 of goods
    expect((await feeOf(b)).payable).toBe('0.00');

    // The minimum cannot move while the offer is live; paused it can, and the editor cannot resume.
    await expect(
      svc().update(maker, p.id, { version: p.version, minOrderAmount: 500 }),
    ).rejects.toMatchObject({ statusCode: 422 });
    p = await svc().changeStatus(maker, p.id, { to: 'PAUSED', reason: 'Raise the minimum' });
    p = await svc().update(maker, p.id, { version: p.version, minOrderAmount: 500 });
    await expect(
      svc().changeStatus(maker, p.id, { to: 'ACTIVE', reason: 'Self approval' }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await svc().changeStatus(checker, p.id, { to: 'ACTIVE', reason: 'Approved now' });
    expect(await feeOf(b)).toMatchObject({ payable: '200.00', freeDeliveryGap: '300.00' });
  });

  it('monthly budget: 10 buyers race for two free deliveries; two win, the rest see the fee', async () => {
    const p = await live({ monthlyDeliveryBudget: 500 }); // each delivery saves ₹200
    const buyers = [];
    for (let i = 0; i < 10; i += 1) buyers.push(await buyerWithCart(2));
    const orders = await Promise.all(buyers.map((b) => buy(b, '200.00')));
    const won = orders.filter((r) => r.statusCode === 201);
    expect(won).toHaveLength(2);
    for (const r of orders.filter((o) => o.statusCode !== 201))
      expect(reason(r)?.reason, r.body).toMatch(/PROMO_LIMIT_REACHED|TOTAL_CHANGED/);
    expect(await spent(p.id)).toBe('400.00');
    expect((await svc().get(p.id)).usage.deliveryBudget).toEqual({
      spent: '400.00',
      left: '100.00',
    });
    const next = await buyerWithCart(2);
    expect((await feeOf(next)).payable).toBe('200.00');

    // A failed / rejected / cancelled order gives it back once, however often it is reversed.
    const orderId = data<{ order: { id: string } }>(won[0]!).order.id;
    const tx = app.diContainer.resolve('runInTransaction');
    await Promise.all(Array.from({ length: 10 }, () => tx((t) => svc().reverseInTx(t, orderId))));
    expect(await spent(p.id)).toBe('200.00');
    expect((await svc().get(p.id)).usage.usedCount).toBe(1);
    expect((await feeOf(next)).payable).toBe('0.00');
  });

  // ── P6: the member's counted free deliveries (wallet-service fake keeps the count) ──

  /** ₹200 of goods, ₹200 delivery; `n` free deliveries left this month, then 50 % off. */
  const member = async (n: number) => {
    const b = await buyerWithCart(2);
    wallet.freeDeliveries.set(b.user, n);
    wallet.members.set(b.user, {
      launched: true,
      tierCode: 'PLUS',
      rank: 1,
      programVersion: 1,
      benefits: [
        {
          type: 'FREE_FREIGHT',
          label: 'Free deliveries',
          percentBp: null,
          minOrderPaise: null,
          quantity: 4,
          deliveryMode: 'FREE',
          afterQuotaPercentBp: 5_000,
        },
      ],
    });
    return b;
  };
  const usesOf = (user: string) =>
    [...wallet.uses].filter(([, u]) => u === user).map(([orderId]) => orderId);

  it('last free delivery: 10 orders of one member race; one is free, the rest must see the new bill', async () => {
    const b = await member(1);
    const orders = await Promise.all(
      Array.from({ length: 10 }, () =>
        call('POST', '/internal/orders/direct', {
          internal: true,
          payload: {
            userId: b.user,
            farmId: b.farmId,
            addressId: b.addressId,
            key: randomUUID(),
            lines: [{ variantId: variant, qty: 2 }],
            expectedTotal: '200.00',
          },
        }),
      ),
    );
    const won = orders.filter((r) => r.statusCode < 300);
    expect(won).toHaveLength(1);
    for (const r of orders.filter((o) => o.statusCode >= 300)) {
      expect(r.statusCode, r.body).toBe(409);
      expect(reason(r)?.reason).toBe('TOTAL_CHANGED');
    }
    expect(usesOf(b.user)).toEqual([data<{ order: { id: string } }>(won[0]!).order.id]);
    // The next one is half price and books nothing.
    expect((await feeOf(b)).payable).toBe('100.00');
    expect((await buy(b, '318.00')).statusCode).toBe(201);
    expect(usesOf(b.user)).toHaveLength(1);
  });

  it('a checkout that fails gives the free delivery back at once', async () => {
    const b = await member(1);
    const repo = app.diContainer.resolve('ordersRepository');
    const fail = vi.spyOn(repo, 'nextOrderNo').mockRejectedValueOnce(new Error('db down'));
    expect((await buy(b, '200.00')).statusCode).toBe(500);
    expect(fail).toHaveBeenCalled();
    expect(usesOf(b.user)).toEqual([]);
    expect((await feeOf(b)).payable).toBe('0.00');
  });

  it('crash after the delivery was counted: a retry with the same key keeps the price and counts once', async () => {
    const b = await member(1);
    const key = `chk-${randomUUID()}`;
    const repo = app.diContainer.resolve('ordersRepository');
    vi.spyOn(repo, 'nextOrderNo').mockRejectedValueOnce(new Error('db down'));
    vi.spyOn(wallet, 'releaseDelivery').mockRejectedValueOnce(new Error('wallet down'));
    expect((await buy(b, '200.00', key)).statusCode).toBe(500);
    expect(usesOf(b.user)).toHaveLength(1); // still booked: the process died before releasing
    const retry = await buy(b, '200.00', key);
    expect(retry.statusCode, retry.body).toBe(201);
    expect(usesOf(b.user)).toEqual([data<{ order: { id: string } }>(retry).order.id]);
  });

  it('a free-delivery offer covers the order: no member delivery is used', async () => {
    await live();
    const b = await member(1);
    const r = await buy(b, '200.00');
    expect(r.statusCode, r.body).toBe(201);
    expect(usesOf(b.user)).toEqual([]);
  });
});
