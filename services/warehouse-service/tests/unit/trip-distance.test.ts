import { describe, expect, it } from 'vitest';

import { tripDistance } from '../../src/features/dispatch/dispatch.rules.js';

const at = (min: number) => new Date(Date.UTC(2026, 11, 3, 6, min));

describe('tripDistance (paid km)', () => {
  it('sums good segments in time order, skips inaccurate points and GPS jumps, reports the largest gap', () => {
    const r = tripDistance([
      { at: at(10), lat: 16.77, lng: 81.68, accuracyM: 10 },
      { at: at(0), lat: 16.75, lng: 81.68, accuracyM: 8 }, // out of order: sorted first
      { at: at(5), lat: 16.9, lng: 81.68, accuracyM: 500 }, // inaccurate: dropped
      { at: at(11), lat: 17.5, lng: 81.68, accuracyM: 5 }, // ~80 km in 1 min: jump, skipped
      { at: at(40), lat: 16.79, lng: 81.68, accuracyM: null },
    ]);
    // 0.02° + 0.02° of latitude ≈ 2.2 + 2.2 km
    expect(r.gpsKm).toBeCloseTo(4.4, 1);
    expect(r.largestGapMin).toBe(30);
    expect(r.points).toBe(3);
  });

  it('no points → zero', () => {
    expect(tripDistance([])).toEqual({ gpsKm: 0, largestGapMin: 0, points: 0 });
  });
});
