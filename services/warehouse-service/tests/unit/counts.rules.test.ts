import { describe, expect, it } from 'vitest';

import { cleanBins, finalQty, nextRun, systemQtyOf, varianceOf, variancePct } from '../../src/features/counts/counts.rules.js';

const shelf = { available: 10, reserved: 4, qcHold: 3, quarantined: 2, damaged: 1, expired: 0, returned: 5 };

describe('counts rules (D-74 W13)', () => {
  it('system qty: AVAILABLE counts reserved units still on the shelf', () => {
    expect(systemQtyOf(shelf, 'AVAILABLE')).toBe(14);
    expect(systemQtyOf(shelf, 'QC_HOLD')).toBe(3);
    expect(systemQtyOf(shelf, 'RETURNED')).toBe(5);
    expect(systemQtyOf(shelf, 'PICKED')).toBe(0);
  });

  it('a recount replaces the first count; variance and % against the snapshot', () => {
    expect(finalQty({ systemQty: 10, countedQty: 8, recountQty: null })).toBe(8);
    expect(finalQty({ systemQty: 10, countedQty: 8, recountQty: 9 })).toBe(9);
    expect(varianceOf({ systemQty: 10, countedQty: 8, recountQty: 9 })).toBe(-1);
    expect(variancePct({ systemQty: 40, countedQty: 38, recountQty: null })).toBe(-5);
    // Found stock where the system had none: % is undefined (null), zero stays 0.
    expect(variancePct({ systemQty: 0, countedQty: 3, recountQty: null })).toBeNull();
    expect(variancePct({ systemQty: 0, countedQty: 0, recountQty: null })).toBe(0);
  });

  it('next run keeps the time of day; month end clamps', () => {
    expect(nextRun(new Date('2026-12-09T03:30:00Z'), 'DAILY').toISOString()).toBe('2026-12-10T03:30:00.000Z');
    expect(nextRun(new Date('2026-12-09T03:30:00Z'), 'WEEKLY').toISOString()).toBe('2026-12-16T03:30:00.000Z');
    expect(nextRun(new Date('2027-01-31T03:30:00Z'), 'MONTHLY').toISOString()).toBe('2027-02-28T03:30:00.000Z');
  });

  it('clean bins = scope bins without a variance line', () => {
    const lines = [
      { binId: 'a', systemQty: 5, countedQty: 5, recountQty: null },
      { binId: 'b', systemQty: 5, countedQty: 4, recountQty: null },
      { binId: 'b', systemQty: 2, countedQty: 2, recountQty: null },
    ];
    expect(cleanBins(lines, ['a', 'b', 'c'])).toEqual(['a', 'c']);
  });
});
