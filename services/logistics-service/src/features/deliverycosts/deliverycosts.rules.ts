import type { DeliveryRates } from '@farmx/infra/delivery';

import type { CostingUnit } from '../../adapters/warehouse-client.js';
import { indiaToday } from '../../middleware/http.js';
import type { CardRow, CostRow } from '../deliveryrates/index.js';

/** Fewer trips than this in a month say nothing about a route: no suggestion. */
export const MIN_TRIPS = 5;
/** Own vehicle: the driver statement pays for vehicle and driver together. */
const OWN_VEHICLE = new Set(['PARTNER', 'THREE_PL']);

export interface TripCostRow {
  id: string;
  kind: 'TRIP' | 'COURIER';
  no: string;
  warehouseId: string;
  vehicleId: string | null;
  vehicleTypeCode: string | null;
  completedAt: string;
  day: string;
  km: number;
  kmSource: 'GPS' | 'ESTIMATE';
  stops: number;
  buyerKm: number;
  kmPaise: number | null;
  driverDayPaise: number | null;
  helperDayPaise: number | null;
  tollsDayPaise: number | null;
  expensePaise: number | null;
  ownVehicle: boolean;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * One completed trip (or courier parcel) as a cost row. Stops = different orders. `buyerKm` = Σ the
 * buyers' own distances (an unmeasured PIN counts as the trip's average). Without GPS the route is
 * estimated as twice the farthest stop; without any distance the cost stays unknown (null).
 */
export function tripCostOf(
  kind: TripCostRow['kind'],
  u: CostingUnit,
  laneKm: (warehouseId: string, pinCode: string) => number | undefined,
  rates: DeliveryRates | null,
): TripCostRow {
  const pins = new Map(u.shipments.map((s) => [s.orderId, s.pinCode]));
  const known = [...pins.values()].flatMap((p) =>
    p === null ? [] : (laneKm(u.warehouseId, p) ?? []),
  );
  const average = known.length === 0 ? 0 : known.reduce((a, b) => a + b, 0) / known.length;
  const gps = u.gpsKm > 0;
  const km = round1(gps ? u.gpsKm : 2 * Math.max(0, ...known));
  const mine = rates?.costs.filter((c) => c.vehicleCode === u.vehicleTypeCode) ?? [];
  const cost =
    kind === 'COURIER' || km === 0
      ? undefined
      : (mine.find((c) => c.warehouseId === u.warehouseId) ??
        mine.find((c) => c.warehouseId === null));
  return {
    id: u.id,
    kind,
    no: u.no,
    warehouseId: u.warehouseId,
    vehicleId: u.vehicleId,
    vehicleTypeCode: u.vehicleTypeCode,
    completedAt: u.completedAt,
    day: indiaToday(new Date(u.completedAt)),
    km,
    kmSource: gps ? 'GPS' : 'ESTIMATE',
    stops: pins.size,
    buyerKm: round1(average * pins.size),
    kmPaise: cost === undefined ? null : Math.round(km * cost.perKmPaise),
    driverDayPaise: cost?.driverPaise ?? null,
    helperDayPaise: cost?.helperPaise ?? null,
    tollsDayPaise: cost?.tollsPaise ?? null,
    expensePaise: u.expensePaise,
    ownVehicle: u.driverType !== null && OWN_VEHICLE.has(u.driverType),
  };
}

/** One warehouse × vehicle type over a month. */
export interface Measured {
  trips: number;
  /** Vehicle-days: a vehicle that went out twice counts once. */
  days: number;
  stops: number;
  km: number;
  buyerKm: number;
  costPaise: number;
  /** Stops of the trips whose cost is known. */
  costedStops: number;
  feePaise: number;
  feeOrders: number;
}

/**
 * What the month says about the draft rates: route share = route km ÷ Σ buyers' distances, and the
 * base price at which the average fee covers the average cost of a drop (target margin 0, rounded up
 * to the rupee). No fee charged yet → the base stays. null = not enough data.
 */
export function suggestionOf(
  m: Measured,
  cost: Pick<CostRow, 'perKmPaise' | 'driverPaise' | 'helperPaise' | 'tollsPaise'>,
  card: Pick<CardRow, 'basePaise' | 'perKmPaise' | 'routeShareBp'>,
) {
  if (m.trips < MIN_TRIPS || m.buyerKm <= 0 || m.costedStops === 0) return null;
  const routeKm = Math.max(1, Math.round(m.km / m.days));
  const drops = Math.max(1, Math.round(m.stops / m.days));
  const routeShareBp = Math.min(10_000, Math.max(1, Math.round((m.km * 10_000) / m.buyerKm)));
  const costPerDropPaise = Math.round(m.costPaise / m.costedStops);
  const avgFeePaise = m.feeOrders === 0 ? 0 : Math.round(m.feePaise / m.feeOrders);
  // The new share already moves the average fee; only the rest goes on the base.
  const shareEffect =
    ((m.buyerKm / m.stops) * card.perKmPaise * (routeShareBp - card.routeShareBp)) / 10_000;
  const base = Math.round(card.basePaise + costPerDropPaise - avgFeePaise - shareEffect);
  const dayPaise =
    cost.driverPaise + cost.helperPaise + cost.tollsPaise + routeKm * cost.perKmPaise;
  return {
    trips: m.trips,
    stops: m.stops,
    routeKm,
    drops,
    routeShareBp,
    costPerDropPaise,
    avgFeePaise,
    currentRouteShareBp: card.routeShareBp,
    currentBasePaise: card.basePaise,
    suggestedBasePaise:
      avgFeePaise === 0 ? card.basePaise : Math.max(0, Math.ceil(base / 100) * 100),
    suggestedMinDrops:
      avgFeePaise === 0 ? null : Math.min(500, Math.max(1, Math.ceil(dayPaise / avgFeePaise))),
  };
}

/** The month before `now` (India time) once its trips are in (from the 3rd), else null. */
export const monthToMeasure = (now: Date): { from: string; to: string } | null => {
  const [y = 0, m = 1, d = 1] = indiaToday(now).split('-').map(Number);
  if (d < 3) return null;
  const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
  return { from: iso(Date.UTC(y, m - 2, 1)), to: iso(Date.UTC(y, m - 1, 0)) };
};
