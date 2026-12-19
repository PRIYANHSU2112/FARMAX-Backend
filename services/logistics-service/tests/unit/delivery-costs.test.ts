import type { DeliveryRates } from '@farmx/infra/delivery';
import { describe, expect, it } from 'vitest';

import type { CostingUnit } from '../../src/adapters/warehouse-client.js';
import {
  type Measured,
  monthToMeasure,
  suggestionOf,
  tripCostOf,
} from '../../src/features/deliverycosts/deliverycosts.rules.js';

const cost = {
  vehicleCode: 'SMALL_TRUCK',
  warehouseId: null as string | null,
  perKmPaise: 1_400,
  driverPaise: 80_000,
  helperPaise: 50_000,
  tollsPaise: 20_000,
  routeKm: 80,
  drops: 16,
};
const rates = { costs: [cost, { ...cost, warehouseId: 'w2', perKmPaise: 2_000 }] };
const unit = (o: Partial<CostingUnit> = {}): CostingUnit => ({
  id: 't1',
  no: 'TRP-1',
  warehouseId: 'w1',
  completedAt: '2026-11-10T19:00:00.000Z',
  vehicleId: 'v1',
  vehicleTypeCode: 'SMALL_TRUCK',
  driverType: 'EMPLOYEE',
  expensePaise: null,
  gpsKm: 80.04,
  shipments: [
    { shipmentId: 's1', orderId: 'o1', pinCode: '534211' },
    { shipmentId: 's2', orderId: 'o1', pinCode: '534211' },
    { shipmentId: 's3', orderId: 'o2', pinCode: '534212' },
  ],
  ...o,
});
const lanes: Record<string, number> = { '534211': 20, '534212': 30 };
const at = (u: CostingUnit, kind: 'TRIP' | 'COURIER' = 'TRIP') =>
  tripCostOf(kind, u, (_w, p) => lanes[p], rates as unknown as DeliveryRates);

describe('D-80 P8 tripCostOf', () => {
  it('GPS km × cost per km; stops = orders; the India day; the warehouse row wins', () => {
    expect(at(unit())).toMatchObject({
      day: '2026-11-11',
      km: 80,
      kmSource: 'GPS',
      stops: 2,
      buyerKm: 50,
      kmPaise: 112_000,
      driverDayPaise: 80_000,
      ownVehicle: false,
    });
    expect(at(unit({ warehouseId: 'w2' })).kmPaise).toBe(160_000);
  });

  it('no GPS → twice the farthest stop; an unmeasured PIN counts as the average', () => {
    const u = unit({ gpsKm: 0 });
    expect(at(u)).toMatchObject({ km: 60, kmSource: 'ESTIMATE' });
    const extra = { shipmentId: 's4', orderId: 'o3', pinCode: '999999' };
    expect(at({ ...u, shipments: [...u.shipments, extra] })).toMatchObject({
      stops: 3,
      buyerKm: 75,
    });
  });

  it('unknown vehicle type, or no distance at all → unknown cost, never ₹0', () => {
    expect(at(unit({ vehicleTypeCode: null })).kmPaise).toBeNull();
    expect(at(unit({ vehicleTypeCode: 'BIKE' })).kmPaise).toBeNull();
    const lost = unit({
      gpsKm: 0,
      shipments: [{ shipmentId: 's', orderId: 'o', pinCode: null }],
    });
    expect(at(lost)).toMatchObject({ km: 0, kmPaise: null, driverDayPaise: null });
    expect(at(unit({ expensePaise: 4_500 }), 'COURIER')).toMatchObject({
      kmPaise: null,
      expensePaise: 4_500,
    });
  });
});

describe('D-80 P8 suggestionOf', () => {
  // PDF example: an 80 km route with 16 buyers 25 km away → 80 ÷ (16 × 25) = 20 %.
  const month: Measured = {
    trips: 20,
    days: 20,
    stops: 320,
    km: 1_600,
    buyerKm: 8_000,
    costPaise: 5_240_000,
    costedStops: 320,
    feePaise: 5_440_000,
    feeOrders: 320,
  };
  const card = { basePaise: 6_000, perKmPaise: 1_400, routeShareBp: 2_500 };

  it('route share, cost per drop, and the base that makes the average fee cover it', () => {
    const s = suggestionOf(month, cost, card);
    // ₹163.75 a drop, ₹170 charged; 5 % less of 25 km × ₹14 = −₹17.50 → base 60 − 6.25 + 17.50.
    expect(s).toMatchObject({
      routeKm: 80,
      drops: 16,
      routeShareBp: 2_000,
      costPerDropPaise: 16_375,
      avgFeePaise: 17_000,
      suggestedBasePaise: 7_200,
      suggestedMinDrops: 16,
    });
    const newAverage = 17_000 + ((s?.suggestedBasePaise ?? 0) - 6_000) - 1_750;
    expect(newAverage).toBeGreaterThanOrEqual(16_375);
    expect(newAverage - 16_375).toBeLessThan(100);
  });

  it('₹2,380 a day at ₹170 a drop needs 14 drops (PDF)', () => {
    const c = { perKmPaise: 1_400, driverPaise: 80_000, helperPaise: 46_000, tollsPaise: 0 };
    expect(suggestionOf(month, c, card)?.suggestedMinDrops).toBe(14);
  });

  it('two trips a day count as one vehicle day; no fee yet keeps the base; little data → null', () => {
    expect(suggestionOf({ ...month, days: 10 }, cost, card)).toMatchObject({
      routeKm: 160,
      drops: 32,
    });
    expect(suggestionOf({ ...month, feePaise: 0, feeOrders: 0 }, cost, card)).toMatchObject({
      suggestedBasePaise: 6_000,
      suggestedMinDrops: null,
    });
    expect(suggestionOf({ ...month, trips: 4 }, cost, card)).toBeNull();
    expect(suggestionOf({ ...month, buyerKm: 0 }, cost, card)).toBeNull();
    expect(suggestionOf({ ...month, costedStops: 0 }, cost, card)).toBeNull();
  });

  it('measures the month before, from the 3rd (India time)', () => {
    expect(monthToMeasure(new Date('2027-01-02T12:00:00Z'))).toBeNull();
    expect(monthToMeasure(new Date('2027-01-02T20:00:00Z'))).toEqual({
      from: '2026-12-01',
      to: '2026-12-31',
    });
    expect(monthToMeasure(new Date('2028-03-10T00:00:00Z'))?.to).toBe('2028-02-29');
  });
});
