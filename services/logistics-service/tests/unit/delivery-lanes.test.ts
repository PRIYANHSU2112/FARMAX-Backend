import { describe, expect, it } from 'vitest';

import {
  buildLanes,
  laneChunks,
  sameLanes,
} from '../../src/features/deliveryrates/deliveryrates.lanes.js';
import { buildSnapshot } from '../../src/features/deliveryrates/deliveryrates.snapshot.js';
import type {
  SettingsRow,
  VehicleTypeRow,
} from '../../src/features/deliveryrates/deliveryrates.types.js';

const settings = { roadFactorBp: 13_000, baseDeliveryDays: 2, kmPerExtraDay: 100 };
const wh = { lat: 16.757, lng: 81.681 };

describe('D-80 buildLanes', () => {
  it('road km = straight line × road factor; days from km; no centroid → district average, estimated', () => {
    const { lanes, unmeasured } = buildLanes(
      wh,
      [
        { pinCode: '534211', lat: 16.757, lng: 81.681, district: 'WG' },
        { pinCode: '534101', lat: 16.9, lng: 81.681, district: 'WG' },
        { pinCode: '534102', lat: null, lng: null, district: 'WG' },
      ],
      [],
      settings,
    );
    expect(unmeasured).toEqual([]);
    const by = new Map(lanes.map((l) => [l.pinCode, l]));
    expect(by.get('534211')).toMatchObject({ roadKm: 0, deliveryDays: 2, estimated: false });
    // 0.143° lat ≈ 15.9 km straight → 20.7 road km.
    expect(by.get('534101')?.roadKm).toBeCloseTo(20.7, 1);
    expect(by.get('534102')).toMatchObject({ estimated: true, source: 'AUTO' });
    // District average of 0 and 20.7, to the tenth.
    expect(by.get('534102')?.roadKm).toBe(
      Math.round(((by.get('534101')?.roadKm ?? 0) / 2) * 10) / 10,
    );
  });

  it('an admin override wins field by field; a far PIN gets extra days', () => {
    const { lanes } = buildLanes(
      wh,
      [{ pinCode: '500001', lat: 17.385, lng: 78.486, district: 'HYD' }],
      [{ pinCode: '500001', roadKm: null, deliveryDays: null, outOfRoutePaise: 5_000 }],
      settings,
    );
    expect(lanes[0]).toMatchObject({ outOfRoutePaise: 5_000, source: 'ADMIN', estimated: false });
    expect(lanes[0]?.deliveryDays).toBe(2 + Math.floor((lanes[0]?.roadKm ?? 0) / 100));
    const fixed = buildLanes(
      wh,
      [{ pinCode: '500001', lat: null, lng: null, district: null }],
      [{ pinCode: '500001', roadKm: 410, deliveryDays: 3, outOfRoutePaise: null }],
      settings,
    );
    expect(fixed.lanes[0]).toMatchObject({ roadKm: 410, deliveryDays: 3, estimated: false });
  });

  it('no warehouse location or nothing to average → no lane, reported', () => {
    expect(
      buildLanes(
        { lat: null, lng: null },
        [{ pinCode: '534211', lat: 1, lng: 1, district: null }],
        [],
        settings,
      ),
    ).toEqual({ lanes: [], unmeasured: ['534211'] });
    expect(
      buildLanes(wh, [{ pinCode: '534211', lat: null, lng: null, district: 'X' }], [], settings)
        .unmeasured,
    ).toEqual(['534211']);
  });

  it('chunks of ≤ 1,000; empty set = one empty chunk; same set in any order is unchanged', () => {
    expect(laneChunks([]).length).toBe(1);
    expect(laneChunks(Array.from({ length: 2_001 }, (_, i) => i)).map((c) => c.length)).toEqual([
      1_000, 1_000, 1,
    ]);
    const l = {
      pinCode: '1',
      roadKm: 1,
      deliveryDays: 2,
      outOfRoutePaise: 0,
      estimated: false,
      source: 'AUTO' as const,
    };
    expect(sameLanes([l, { ...l, pinCode: '2' }], [{ ...l, pinCode: '2' }, l])).toBe(true);
    expect(sameLanes([l], [{ ...l, roadKm: 1.1 }])).toBe(false);
  });
});

describe('D-80 buildSnapshot', () => {
  const s = {
    minFeePaise: 4_900,
    volumetricDivisor: 5_000_000,
    bulkKg: 5_000,
    defaultGrams: 1_000,
    defaultGramsByCategory: {},
    fuelBasePaise: 9_000,
    fuelStepPaise: 300,
    fuelStepBp: 200,
    failedDeliveryBp: 6_000,
    handlingPaise: 3_000,
    latePenaltyPaise: 10_000,
    roadFactorBp: 13_000,
    baseDeliveryDays: 2,
    kmPerExtraDay: 100,
    version: 0,
    updatedBy: null,
    updatedAt: new Date(),
  } satisfies SettingsRow;
  const type = (o: Partial<VehicleTypeRow>): VehicleTypeRow => ({
    id: 't1',
    code: 'BIKE',
    name: 'Bike',
    maxGrams: 20_000,
    maxKm: 30,
    coldCapable: false,
    isCourier: false,
    minDrops: null,
    status: 'ACTIVE',
    warehouseIds: [],
    version: 0,
    updatedBy: 'u',
    updatedAt: new Date(),
    ...o,
  });
  const base = {
    settings: s,
    minimums: [{ warehouseId: 'w1', minFeePaise: 3_900 }],
    fuelPaise: 9_300,
    costs: [],
    cards: [],
    courier: [],
    bulk: [],
  };

  it('lists what blocks a publish and leaves paused types out', () => {
    const { issues } = buildSnapshot(
      { ...base, vehicleTypes: [type({}), type({ id: 't2', code: 'COURIER', isCourier: true })] },
      0,
    );
    expect(issues.map((i) => i.path).sort()).toEqual([
      'cards',
      'cards.BIKE',
      'costs.BIKE',
      'courier',
    ]);
    const paused = buildSnapshot({ ...base, vehicleTypes: [type({ status: 'PAUSED' })] }, 0);
    expect(paused.rates.vehicleTypes).toEqual([]);
    expect(paused.issues[0]?.path).toBe('vehicleTypes');
  });

  it('maps rows to the calculator snapshot (codes, sorted bands, minimums, fuel)', () => {
    const { rates, issues } = buildSnapshot(
      {
        ...base,
        vehicleTypes: [type({})],
        cards: [
          {
            id: 'c',
            vehicleTypeId: 't1',
            warehouseId: null,
            kind: 'NORMAL',
            basePaise: 4_000,
            includedGrams: 5_000,
            perKmPaise: 1_000,
            routeShareBp: 10_000,
            perExtraKgPaise: 500,
            distanceBands: [
              { overKm: 50, addPaise: 1 },
              { overKm: 10, addPaise: 2 },
            ],
            version: 0,
            updatedBy: 'u',
            updatedAt: new Date(),
          },
        ],
        costs: [
          {
            id: 'k',
            vehicleTypeId: 't1',
            warehouseId: null,
            perKmPaise: 300,
            driverPaise: 60_000,
            helperPaise: 0,
            tollsPaise: 0,
            routeKm: 80,
            drops: 20,
            version: 0,
            updatedBy: 'u',
            updatedAt: new Date(),
          },
        ],
      },
      7,
    );
    expect(issues).toEqual([]);
    expect(rates.version).toBe(7);
    expect(rates.cards[0]).toMatchObject({
      vehicleCode: 'BIKE',
      distanceBands: [{ overKm: 10 }, { overKm: 50 }],
    });
    expect(rates.costs[0]?.vehicleCode).toBe('BIKE');
    expect(rates.settings.warehouseMinFeePaise).toEqual({ w1: 3_900 });
    expect(rates.settings.fuel.currentPaise).toBe(9_300);
    expect(rates.vehicleTypes[0]?.warehouseIds).toBeNull();
  });
});
