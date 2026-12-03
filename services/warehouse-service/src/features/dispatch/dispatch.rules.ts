/** Paid-km rules (D-67 Phase 6): GPS points of one trip → kilometres. */
export interface TrackPoint {
  at: Date;
  lat: number;
  lng: number;
  accuracyM: number | null;
}

const MAX_ACCURACY_M = 50;
const MAX_SPEED_KMH = 120;

const haversineKm = (a: TrackPoint, b: TrackPoint): number => {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
};

/**
 * Sum of straight segments between good points (accuracy ≤ 50 m), in time order. A point that would
 * need > 120 km/h from the last kept point is a GPS jump and is skipped. `largestGapMin` = longest
 * time between kept points (a long gap = missing track, flagged for km review).
 */
export const tripDistance = (points: readonly TrackPoint[]) => {
  const good = points
    .filter((p) => p.accuracyM === null || p.accuracyM <= MAX_ACCURACY_M)
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  let km = 0;
  let largestGapMs = 0;
  let last: TrackPoint | undefined;
  let kept = 0;
  for (const p of good) {
    if (last === undefined) {
      last = p;
      kept = 1;
      continue;
    }
    const ms = p.at.getTime() - last.at.getTime();
    const d = haversineKm(last, p);
    if (ms <= 0 || (d / ms) * 3_600_000 > MAX_SPEED_KMH) continue;
    km += d;
    largestGapMs = Math.max(largestGapMs, ms);
    last = p;
    kept += 1;
  }
  return {
    gpsKm: Math.round(km * 10) / 10,
    largestGapMin: Math.round(largestGapMs / 60_000),
    points: kept,
  };
};
