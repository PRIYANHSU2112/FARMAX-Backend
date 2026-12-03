import type { Stop } from '../../adapters/warehouse-client.js';

/** Shipment statuses after which a stop needs no visit. */
export const DONE = new Set([
  'DELIVERED',
  'FULFILLED',
  'DELIVERY_FAILED',
  'RETURNED_TO_WAREHOUSE',
  'CANCELLED',
]);

interface Point {
  lat: number;
  lng: number;
}

/** Straight-line distance in km. */
export const kmBetween = (a: Point, b: Point): number => {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
};

const pointOf = (s: Stop): Point | null =>
  s.address.lat === null || s.address.lng === null
    ? null
    : { lat: s.address.lat, lng: s.address.lng };

/**
 * Estimates for the stops still to visit, in order: road km (straight line × roadFactor) from the
 * previous point and the arrival time at the average speed. Done stops and stops without
 * coordinates get none (and do not move the chain).
 */
export function estimate(
  from: Point | null,
  stops: readonly Stop[],
  geo: { roadFactor: number; avgSpeedKmh: number },
  now: Date,
): Map<string, { distanceKm: number; etaAt: string }> {
  const out = new Map<string, { distanceKm: number; etaAt: string }>();
  let at = from;
  let totalKm = 0;
  for (const s of stops) {
    const p = pointOf(s);
    if (DONE.has(s.status) || p === null || at === null) {
      if (p !== null && !DONE.has(s.status)) at = p;
      continue;
    }
    const legKm = kmBetween(at, p) * geo.roadFactor;
    totalKm += legKm;
    out.set(s.shipmentId, {
      distanceKm: Math.round(legKm * 10) / 10,
      etaAt: new Date(now.getTime() + (totalKm / geo.avgSpeedKmh) * 3_600_000).toISOString(),
    });
    at = p;
  }
  return out;
}

/** Planned round trip in road km: node → every stop in order → node (plan §4.3 km review). */
export function plannedKm(
  node: Point | null,
  stops: readonly Stop[],
  roadFactor: number,
): number | null {
  if (node === null) return null;
  const pts = stops.flatMap((s) => {
    const p = pointOf(s);
    return p === null ? [] : [p];
  });
  if (pts.length === 0) return null;
  let km = 0;
  let at = node;
  for (const p of [...pts, node]) {
    km += kmBetween(at, p);
    at = p;
  }
  return Math.round(km * roadFactor * 10) / 10;
}
