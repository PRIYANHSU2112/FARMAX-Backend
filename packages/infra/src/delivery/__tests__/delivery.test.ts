import { describe, expect, it } from 'vitest';

import {
  type DeliveryRates,
  type ShipItem,
  applyDeliveryBenefit,
  billableGrams,
  cheapestShipment,
  costPerDrop,
  fuelFactorBp,
  quoteDelivery,
  shipmentCost,
} from '../index.js';

/** The PDF's sample rates (18 Dec 2026), in paise / grams. */
const W = 'wh-central';
const rates = (over: Partial<DeliveryRates> = {}): DeliveryRates => ({
  version: 1,
  settings: {
    minFeePaise: 4_900,
    warehouseMinFeePaise: {},
    volumetricDivisor: 5_000_000,
    bulkKg: 5_000,
    defaultGrams: 1_000,
    defaultGramsByCategory: { feed: 25_000 },
    fuel: { basePaise: 9_000, stepPaise: 300, stepBp: 200, currentPaise: 9_000 },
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
      maxKm: 10,
      coldCapable: false,
      isCourier: false,
      warehouseIds: null,
    },
    {
      code: 'SMALL_TRUCK',
      name: 'Small truck',
      maxGrams: 750_000,
      maxKm: 50,
      coldCapable: false,
      isCourier: false,
      warehouseIds: null,
    },
    {
      code: 'TRUCK',
      name: 'Truck',
      maxGrams: 5_000_000,
      maxKm: 200,
      coldCapable: false,
      isCourier: false,
      warehouseIds: null,
    },
    {
      code: 'COURIER',
      name: 'Courier',
      maxGrams: 100_000,
      maxKm: null,
      coldCapable: false,
      isCourier: true,
      warehouseIds: null,
    },
    {
      code: 'COLD_VAN',
      name: 'Cold van',
      maxGrams: 500_000,
      maxKm: null,
      coldCapable: true,
      isCourier: false,
      warehouseIds: null,
    },
  ],
  cards: [
    {
      vehicleCode: 'BIKE',
      warehouseId: null,
      kind: 'NORMAL',
      basePaise: 2_000,
      includedGrams: 5_000,
      perKmPaise: 500,
      routeShareBp: 4_000,
      perExtraKgPaise: 200,
      distanceBands: [],
    },
    {
      vehicleCode: 'SMALL_TRUCK',
      warehouseId: null,
      kind: 'NORMAL',
      basePaise: 10_000,
      includedGrams: 10_000,
      perKmPaise: 1_000,
      routeShareBp: 2_000,
      perExtraKgPaise: 300,
      distanceBands: [],
    },
    {
      vehicleCode: 'TRUCK',
      warehouseId: null,
      kind: 'NORMAL',
      basePaise: 50_000,
      includedGrams: 300_000,
      perKmPaise: 2_000,
      routeShareBp: 6_000,
      perExtraKgPaise: 50,
      distanceBands: [],
    },
    {
      vehicleCode: 'COLD_VAN',
      warehouseId: null,
      kind: 'COLD',
      basePaise: 49_500,
      includedGrams: 5_000,
      perKmPaise: 0,
      routeShareBp: 0,
      perExtraKgPaise: 1_500,
      distanceBands: [
        { overKm: 50, addPaise: 10_000 },
        { overKm: 200, addPaise: 25_000 },
        { overKm: 600, addPaise: 50_000 },
      ],
    },
  ],
  courier: [
    {
      upToKm: 200,
      bands: [
        { upToGrams: 10_000, chargePaise: 21_900, costPaise: 21_900 },
        { upToGrams: 25_000, chargePaise: 29_900, costPaise: 29_900 },
        { upToGrams: 50_000, chargePaise: 39_900, costPaise: 39_900 },
      ],
      extraPer10Kg: { chargePaise: 6_000, costPaise: 6_000 },
    },
    {
      upToKm: 600,
      bands: [
        { upToGrams: 10_000, chargePaise: 29_900, costPaise: 29_900 },
        { upToGrams: 25_000, chargePaise: 42_900, costPaise: 42_900 },
        { upToGrams: 50_000, chargePaise: 62_900, costPaise: 62_900 },
      ],
      extraPer10Kg: { chargePaise: 9_500, costPaise: 9_500 },
    },
    {
      upToKm: null,
      bands: [
        { upToGrams: 10_000, chargePaise: 42_900, costPaise: 42_900 },
        { upToGrams: 25_000, chargePaise: 64_900, costPaise: 64_900 },
        { upToGrams: 50_000, chargePaise: 97_900, costPaise: 97_900 },
      ],
      extraPer10Kg: { chargePaise: 15_000, costPaise: 15_000 },
    },
  ],
  bulk: [{ warehouseId: null, upToKm: null, perTonnePaise: 150_000, minPaise: 500_000 }],
  costs: [
    {
      vehicleCode: 'BIKE',
      warehouseId: null,
      perKmPaise: 400,
      driverPaise: 60_000,
      helperPaise: 0,
      tollsPaise: 0,
      routeKm: 40,
      drops: 20,
    },
    {
      vehicleCode: 'SMALL_TRUCK',
      warehouseId: null,
      perKmPaise: 1_600,
      driverPaise: 55_000,
      helperPaise: 35_000,
      tollsPaise: 20_000,
      routeKm: 80,
      drops: 16,
    },
    {
      vehicleCode: 'TRUCK',
      warehouseId: null,
      perKmPaise: 2_800,
      driverPaise: 90_000,
      helperPaise: 50_000,
      tollsPaise: 50_000,
      routeKm: 120,
      drops: 5,
    },
  ],
  ...over,
});

const bag: ShipItem = {
  qty: 1,
  grams: 5_000,
  lengthMm: 400,
  widthMm: 300,
  heightMm: 120,
  cold: false,
};
const drinker: ShipItem = {
  qty: 1,
  grams: 1_800,
  lengthMm: 450,
  widthMm: 450,
  heightMm: 300,
  cold: false,
};
const vaccine: ShipItem = {
  qty: 1,
  grams: 300,
  lengthMm: null,
  widthMm: null,
  heightMm: null,
  cold: true,
};

const quote = (
  items: ShipItem[],
  km: number,
  r = rates(),
  o: { outOfRoutePaise?: number; bulkBuyer?: boolean } = {},
) => {
  const b = billableGrams(items, r.settings);
  return quoteDelivery(r, {
    warehouseId: W,
    km,
    normal: b.normal,
    cold: b.cold,
    outOfRoutePaise: o.outOfRoutePaise ?? 0,
    bulkBuyer: o.bulkBuyer ?? false,
  });
};
const bags = (n: number) => [{ ...bag, qty: n }];

describe('D-80 PDF worked examples', () => {
  it.each([
    ['1 bag, 1 km: bike ₹22 raised to the ₹49 minimum', bags(1), 1, 'BIKE', 4_900, 2_200],
    ['2 bags, 10 km: bike ₹20 + ₹20 + 5 kg × ₹2', bags(2), 10, 'BIKE', 5_000, 5_000],
    ['2 bags, 25 km: small truck ₹100 + ₹50', bags(2), 25, 'SMALL_TRUCK', 15_000, 15_000],
    [
      '1 drinker, 25 km: size counts (12.15 kg) → + 3 kg × ₹3',
      [drinker],
      25,
      'SMALL_TRUCK',
      15_900,
      15_900,
    ],
    ['14 bags, 70 kg, 25 km: + 60 kg × ₹3', bags(14), 25, 'SMALL_TRUCK', 33_000, 33_000],
    [
      '100 bags, 500 kg, 25 km: truck ₹500 + ₹300 + 200 kg × ₹0.50',
      bags(100),
      25,
      'TRUCK',
      90_000,
      90_000,
    ],
    ['2 bags, 120 km: courier, up to 10 kg / 200 km', bags(2), 120, 'COURIER', 21_900, 21_900],
    ['5 bags, 25 kg, 25 km (before the free rule)', bags(5), 25, 'SMALL_TRUCK', 19_500, 19_500],
    ['6 bags, 30 kg, 25 km', bags(6), 25, 'SMALL_TRUCK', 21_000, 21_000],
  ] as const)('%s', (_name, items, km, vehicle, fee, calculated) => {
    const q = quote([...items], km);
    expect(q).toMatchObject({
      status: 'OK',
      vehicleCode: vehicle,
      fullFeePaise: fee,
      calculatedPaise: calculated,
    });
    expect(q.minimumApplied).toBe(fee > calculated);
  });

  it('the small truck would charge ₹1,620 for 500 kg, so the truck wins', () => {
    const r = rates({ vehicleTypes: rates().vehicleTypes.filter((v) => v.code !== 'TRUCK') });
    expect(quote(bags(100), 25, r).fullFeePaise).toBe(162_000);
  });

  it('2 bags + 2 vaccine packs, 25 km: ₹150 normal + ₹495 cold = ₹645', () => {
    const q = quote([...bags(2), { ...vaccine, qty: 2 }], 25);
    expect(q.parts).toMatchObject({ baseDrop: 10_000, distance: 5_000, cold: 49_500 });
    expect(q).toMatchObject({
      vehicleCode: 'SMALL_TRUCK',
      coldVehicleCode: 'COLD_VAN',
      fullFeePaise: 64_500,
    });
  });

  it('split example: 2 bags + 1 drinker = 17.91 kg billable → ₹100 + ₹50 + ₹24 = ₹174', () => {
    const q = quote([...bags(2), drinker], 25);
    expect(q.billable.normal.grams).toBe(17_910);
    expect(q.parts).toMatchObject({
      baseDrop: 10_000,
      distance: 5_000,
      extraWeight: 2_400,
      fuelAdjustment: 0,
    });
    expect(q.fullFeePaise).toBe(17_400);
  });

  it('cost per drop: bike ₹38, small truck ₹148.75, truck ₹1,052', () => {
    expect(rates().costs.map(costPerDrop)).toEqual([3_800, 14_875, 105_200]);
  });

  it('shipment cost: small truck, 25 km, 20 kg = ₹148.75 (no double-counted km)', () => {
    expect(shipmentCost(rates(), W, 'SMALL_TRUCK', 25, 20_000)).toBe(14_875);
  });

  it('split shipments at buyer-rate costs: ₹150 depot + ₹299 courier = ₹449 for FarmX', () => {
    expect(shipmentCost(rates(), W, 'COURIER', 120, 12_150)).toBe(29_900);
  });

  it('cheapest shipment: the lowest cost among the vehicles that can carry it', () => {
    const best = (km: number, grams: number) => cheapestShipment(rates(), W, km, grams, 'NORMAL');
    const all = (km: number, grams: number) =>
      rates()
        .vehicleTypes.map((v) => shipmentCost(rates(), W, v.code, km, grams))
        .filter((c) => c !== null);
    expect(best(25, 20_000)).toEqual({ vehicleCode: 'SMALL_TRUCK', costPaise: 14_875 });
    expect(best(120, 12_150)).toEqual({ vehicleCode: 'COURIER', costPaise: 29_900 });
    expect(best(5, 1_000)?.costPaise).toBeLessThanOrEqual(Math.min(...all(5, 1_000)));
    expect(cheapestShipment({ ...rates(), costs: [], courier: [] }, W, 25, 20_000, 'NORMAL')).toBe(
      null,
    );
  });
});

describe('D-80 minimum fee and benefits', () => {
  const flat = (basePaise: number) =>
    rates({
      vehicleTypes: [rates().vehicleTypes[0]!],
      cards: [{ ...rates().cards[0]!, basePaise, perKmPaise: 0 }],
    });

  it.each([
    [1_000, 4_900],
    [4_800, 4_900],
    [4_900, 4_900],
    [5_000, 5_000],
  ])('calculated %i paise with a ₹49 minimum → %i', (base, fee) => {
    expect(quote(bags(1), 1, flat(base)).fullFeePaise).toBe(fee);
  });

  it('a warehouse minimum replaces the general one', () => {
    const r = flat(1_000);
    const own = rates({ ...r, settings: { ...r.settings, warehouseMinFeePaise: { [W]: 2_900 } } });
    expect(quote(bags(1), 1, own).fullFeePaise).toBe(2_900);
  });

  it('free stays ₹0 (never raised to the minimum)', () => {
    expect(
      applyDeliveryBenefit(17_400, [{ source: 'PROMOTION', ref: 'p', savingPaise: 17_400 }], 4_900),
    ).toMatchObject({
      payablePaise: 0,
      savingPaise: 17_400,
    });
  });

  it('50% off an ₹80 fee charges the ₹49 minimum; 50% off ₹49 saves nothing', () => {
    expect(
      applyDeliveryBenefit(
        8_000,
        [{ source: 'MEMBERSHIP', ref: 'SAVER', savingPaise: 4_000 }],
        4_900,
      ),
    ).toMatchObject({
      payablePaise: 4_900,
      savingPaise: 3_100,
    });
    expect(
      applyDeliveryBenefit(
        4_900,
        [{ source: 'MEMBERSHIP', ref: 'SAVER', savingPaise: 2_450 }],
        4_900,
      ),
    ).toEqual({
      benefit: null,
      savingPaise: 0,
      payablePaise: 4_900,
    });
  });

  it('the largest saving wins; on a tie the first (admin promotion) wins', () => {
    const tie = applyDeliveryBenefit(
      17_400,
      [
        { source: 'PROMOTION', ref: 'FREE', savingPaise: 17_400 },
        { source: 'MEMBERSHIP', ref: 'PLUS', savingPaise: 17_400 },
      ],
      4_900,
    );
    expect(tie.benefit?.source).toBe('PROMOTION');
    // Both stop at the ₹49 minimum, so the buyer pays the same: still a tie.
    const atMinimum = applyDeliveryBenefit(
      17_400,
      [
        { source: 'PROMOTION', ref: 'FLAT', savingPaise: 13_000 },
        { source: 'MEMBERSHIP', ref: 'PLUS', savingPaise: 17_000 },
      ],
      4_900,
    );
    expect(atMinimum).toMatchObject({ benefit: { source: 'PROMOTION' }, payablePaise: 4_900 });
    const bigger = applyDeliveryBenefit(
      17_400,
      [
        { source: 'PROMOTION', ref: 'HALF', savingPaise: 8_700 },
        { source: 'MEMBERSHIP', ref: 'PLUS', savingPaise: 17_400 },
      ],
      4_900,
    );
    expect(bigger.benefit?.source).toBe('MEMBERSHIP');
  });
});

describe('D-80 vehicle choice, limits and properties', () => {
  it('20 kg rides the bike; 21 kg needs the small truck', () => {
    expect(quote([{ ...bag, grams: 20_000, lengthMm: null }], 5)).toMatchObject({
      vehicleCode: 'BIKE',
      fullFeePaise: 6_000,
    });
    expect(quote([{ ...bag, grams: 21_000, lengthMm: null }], 5)).toMatchObject({
      vehicleCode: 'SMALL_TRUCK',
      fullFeePaise: 14_300,
    });
  });

  it('10 km rides the bike; 11 km needs the small truck', () => {
    expect(quote(bags(1), 10)).toMatchObject({ vehicleCode: 'BIKE', fullFeePaise: 4_900 });
    expect(quote(bags(1), 11)).toMatchObject({ vehicleCode: 'SMALL_TRUCK', fullFeePaise: 12_200 });
  });

  it('a paused vehicle type (left out of the snapshot) → the next cheapest', () => {
    const r = rates({ vehicleTypes: rates().vehicleTypes.filter((v) => v.code !== 'BIKE') });
    expect(quote(bags(2), 10, r)).toMatchObject({
      vehicleCode: 'SMALL_TRUCK',
      fullFeePaise: 12_000,
    });
  });

  it('a vehicle type only at another warehouse is not used here', () => {
    const r = rates({
      vehicleTypes: rates().vehicleTypes.map((v) =>
        v.code === 'BIKE' ? { ...v, warehouseIds: ['other'] } : v,
      ),
    });
    expect(quote(bags(2), 10, r).vehicleCode).toBe('SMALL_TRUCK');
  });

  it('no vehicle and no courier fits → QUOTE_REQUIRED ("Contact us for a quote")', () => {
    expect(quote([{ ...bag, grams: 150_000, lengthMm: null }], 300)).toMatchObject({
      status: 'QUOTE_REQUIRED',
      fullFeePaise: 0,
    });
  });

  it('feed-mill buyers and loads over the bulk limit use the per-tonne card', () => {
    expect(quote(bags(4), 25, rates(), { bulkBuyer: true })).toMatchObject({
      status: 'BULK',
      fullFeePaise: 500_000,
    });
    expect(quote([{ ...bag, grams: 6_000_000, lengthMm: null }], 25)).toMatchObject({
      status: 'BULK',
      fullFeePaise: 900_000,
    });
    expect(quote(bags(4), 25, rates({ bulk: [] }), { bulkBuyer: true }).status).toBe(
      'QUOTE_REQUIRED',
    );
  });

  it('volumetric weight counts when higher than real weight', () => {
    expect(billableGrams([drinker], rates().settings).normal).toEqual({
      grams: 12_150,
      estimated: false,
    });
  });

  it('a missing weight uses the category default, else the global default, and is flagged', () => {
    const s = rates().settings;
    const noWeight = { ...bag, grams: null, lengthMm: null };
    expect(billableGrams([{ ...noWeight, rootCategoryId: 'feed' }], s).normal).toEqual({
      grams: 25_000,
      estimated: true,
    });
    expect(billableGrams([noWeight], s).normal).toEqual({ grams: 1_000, estimated: true });
  });

  it('cold only, normal only, and both together', () => {
    expect(quote([{ ...vaccine, qty: 2 }], 25)).toMatchObject({
      vehicleCode: null,
      fullFeePaise: 49_500,
    });
    expect(quote(bags(2), 25)).toMatchObject({ coldVehicleCode: null, fullFeePaise: 15_000 });
    expect(quote([{ ...vaccine, qty: 30 }], 120).parts.cold).toBe(49_500 + 4 * 1_500 + 10_000);
  });

  it('heavier or farther never costs less (sample rates, up to 2,000 kg and 900 km)', () => {
    const fee = (kg: number, km: number) => {
      const q = quote([{ ...bag, grams: kg * 1_000, lengthMm: null }], km);
      return q.status === 'QUOTE_REQUIRED' ? Infinity : q.fullFeePaise;
    };
    for (const km of [1, 5, 10, 11, 25, 50, 51, 120, 200, 201, 600, 601, 900])
      for (let kg = 1; kg < 2_000; kg += 7)
        expect(fee(kg + 7, km)).toBeGreaterThanOrEqual(fee(kg, km));
    for (const kg of [1, 5, 20, 21, 70, 100, 101, 500, 1_999])
      for (let km = 1; km < 900; km += 9)
        expect(fee(kg, km + 9)).toBeGreaterThanOrEqual(fee(kg, km));
  });
});

describe('D-80 fuel factor', () => {
  const at = (currentPaise: number) =>
    fuelFactorBp({ basePaise: 9_000, stepPaise: 300, stepBp: 200, currentPaise });

  it('diesel up ₹2 → 0, ₹3 → +2%, ₹7 → +4% (full ₹3 steps)', () => {
    expect([at(9_200), at(9_300), at(9_700)]).toEqual([10_000, 10_200, 10_400]);
  });

  it('steps count toward zero: ₹89 → 0, ₹88 → 0, ₹87 → −2%, ₹84 → −4%', () => {
    expect([at(8_900), at(8_800), at(8_700), at(8_400)]).toEqual([10_000, 10_000, 9_800, 9_600]);
  });

  it('applies to the normal vehicle fee only, not cold or out-of-route', () => {
    const r = rates();
    const up = rates({
      settings: { ...r.settings, fuel: { ...r.settings.fuel, currentPaise: 9_700 } },
    });
    expect(quote(bags(2), 25, up).fullFeePaise).toBe(15_600);
    const q = quote([...bags(2), vaccine], 25, up, { outOfRoutePaise: 5_000 });
    expect(q.parts).toMatchObject({ fuelAdjustment: 600, cold: 49_500, outOfRoute: 5_000 });
    expect(q.fullFeePaise).toBe(15_600 + 49_500 + 5_000);
  });
});
