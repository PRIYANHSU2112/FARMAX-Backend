import { type DeliverySettings, laneDays } from '@farmx/infra/delivery';
import type { DeliveryLaneV1 } from '@farmx/infra/events';
import { distanceKm } from '@farmx/infra/routing';

export interface LanePin {
  pinCode: string;
  lat: number | null;
  lng: number | null;
  district: string | null;
}

export interface LaneOverride {
  pinCode: string;
  roadKm: number | null;
  deliveryDays: number | null;
  outOfRoutePaise: number | null;
}

export interface BuiltLane extends DeliveryLaneV1 {
  source: 'AUTO' | 'ADMIN';
}

export interface LaneBuild {
  lanes: BuiltLane[];
  /** PINs left out: no centroid and nothing measured to average from (reported as gaps). */
  unmeasured: string[];
}

const tenth = (km: number) => Math.round(km * 10) / 10;
const average = (xs: readonly number[]) => tenth(xs.reduce((a, b) => a + b, 0) / xs.length);

/**
 * D-80 lanes of one warehouse (pure). Road km = straight line × road factor; a PIN without a
 * centroid takes the average km of its district (else of the whole warehouse), `estimated`. An
 * admin override wins field by field. Days = base + one per `kmPerExtraDay`. Sorted by PIN.
 */
export function buildLanes(
  warehouse: { lat: number | null; lng: number | null },
  pins: readonly LanePin[],
  overrides: readonly LaneOverride[],
  settings: Pick<DeliverySettings, 'roadFactorBp' | 'baseDeliveryDays' | 'kmPerExtraDay'>,
): LaneBuild {
  if (warehouse.lat === null || warehouse.lng === null)
    return { lanes: [], unmeasured: pins.map((p) => p.pinCode) };
  const measured = new Map<string, number>();
  const byDistrict = new Map<string, number[]>();
  for (const p of pins) {
    const km = distanceKm(warehouse, p);
    if (km === null) continue;
    const road = tenth((km * settings.roadFactorBp) / 10_000);
    measured.set(p.pinCode, road);
    if (p.district !== null)
      byDistrict.set(p.district, [...(byDistrict.get(p.district) ?? []), road]);
  }
  const all = [...measured.values()];
  const override = new Map(overrides.map((o) => [o.pinCode, o]));
  const lanes: BuiltLane[] = [];
  const unmeasured: string[] = [];
  for (const p of [...pins].sort((a, b) => a.pinCode.localeCompare(b.pinCode))) {
    const o = override.get(p.pinCode);
    let km = measured.get(p.pinCode);
    let estimated = false;
    if (km === undefined) {
      const near = p.district === null ? undefined : byDistrict.get(p.district);
      const pool = near ?? all;
      if (pool.length > 0) {
        km = average(pool);
        estimated = true;
      }
    }
    if (o?.roadKm != null) {
      km = o.roadKm;
      estimated = false;
    }
    if (km === undefined) {
      unmeasured.push(p.pinCode);
      continue;
    }
    lanes.push({
      pinCode: p.pinCode,
      roadKm: km,
      deliveryDays: o?.deliveryDays ?? laneDays(settings, km),
      outOfRoutePaise: o?.outOfRoutePaise ?? 0,
      estimated,
      source: o === undefined ? 'AUTO' : 'ADMIN',
    });
  }
  return { lanes, unmeasured };
}

/** Same lane set (order-insensitive)? Then no new lane version is cut. */
export const sameLanes = (a: readonly BuiltLane[], b: readonly BuiltLane[]): boolean => {
  if (a.length !== b.length) return false;
  const key = (l: BuiltLane) =>
    `${l.pinCode}|${l.roadKm}|${l.deliveryDays}|${l.outOfRoutePaise}|${l.estimated}|${l.source}`;
  const left = new Set(a.map(key));
  return b.every((l) => left.has(key(l)));
};

/** ≤ 1,000 lanes per event; an empty set is one empty chunk (consumers delete everything). */
export const laneChunks = <T>(lanes: readonly T[], size = 1_000): T[][] => {
  if (lanes.length === 0) return [[]];
  const out: T[][] = [];
  for (let i = 0; i < lanes.length; i += size) out.push(lanes.slice(i, i + size));
  return out;
};
