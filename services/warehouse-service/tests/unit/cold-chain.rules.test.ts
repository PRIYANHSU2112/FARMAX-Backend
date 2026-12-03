import { describe, expect, it } from 'vitest';

import { metresBetween, tabOf } from '../../src/features/dispatch/dispatch.driver.js';
import {
  FULFILMENT_SETTINGS,
  boxRange,
  hazConflict,
} from '../../src/features/fulfilment/fulfilment.rules.js';

const RANGES = FULFILMENT_SETTINGS['fulfilment.temperatureRanges'];

describe('D-67 box temperature range (intersection of the lines’ classes)', () => {
  it('a class alone keeps its range; ambient has none', () => {
    expect(boxRange(['CC_REF'], RANGES)).toEqual({ minC: 2, maxC: 8 });
    expect(boxRange(['AMB'], RANGES)).toEqual({ minC: null, maxC: null });
  });

  it('mixed classes narrow to the overlap', () => {
    expect(boxRange(['AMB', 'CC_REF'], RANGES)).toEqual({ minC: 2, maxC: 8 });
    expect(boxRange(['AMB_CTL', 'CC_REF'], RANGES)).toEqual({ minC: 2, maxC: 8 });
  });

  it('no overlap → null (the shipment must be split)', () => {
    expect(boxRange(['CC_REF', 'CC_FRZ'], RANGES)).toBeNull();
  });

  it('an unknown class does not limit the box', () => {
    expect(boxRange(['XYZ', 'CC_REF'], RANGES)).toEqual({ minC: 2, maxC: 8 });
  });
});

describe('D-67 HAZ segregation (FR-WHS-008)', () => {
  const line = (
    temperatureClass: string,
    hazardClass: string | null = null,
    rootCategoryId: string | null = null,
  ) => ({
    temperatureClass,
    hazardClass,
    rootCategoryId,
  });
  it('HAZ with cold-chain or feed lines is refused', () => {
    expect(hazConflict([line('HAZ'), line('CC_REF')], [])).toBe(true);
    expect(hazConflict([line('AMB', 'UN1993'), line('AMB', null, 'feed')], ['feed'])).toBe(true);
  });

  it('HAZ alone, or with other ambient goods, is fine; no HAZ is fine', () => {
    expect(hazConflict([line('HAZ'), line('AMB')], ['feed'])).toBe(false);
    expect(hazConflict([line('CC_REF'), line('AMB', null, 'feed')], ['feed'])).toBe(false);
  });
});

describe('D-67 driver helpers', () => {
  it('delivery tabs from shipment statuses', () => {
    expect(tabOf('OUT_FOR_DELIVERY')).toBe('IN_DELIVERY');
    expect(tabOf('DELIVERED')).toBe('COMPLETED');
    expect(tabOf('DELIVERY_FAILED')).toBe('PENDING');
    expect(tabOf('RETURNED_TO_WAREHOUSE')).toBe('CANCELLED');
  });

  it('distance in metres (back-at-depot radius)', () => {
    const node = { lat: 16.71, lng: 81.1 };
    expect(metresBetween(node, node)).toBe(0);
    const d = metresBetween(node, { lat: 16.7105, lng: 81.1004 });
    expect(d).toBeGreaterThan(50);
    expect(d).toBeLessThan(80);
  });
});
