import { createHash } from 'node:crypto';

import type { DeliveryRates } from '@farmx/infra/delivery';

/** D-80 P8 minimum route load: a hint on the trip, never a block. null = no minimum is set. */
export const routeLoad = (
  rates: Pick<DeliveryRates, 'vehicleTypes'> | null,
  vehicleTypeCode: string | null,
  drops: number,
) => {
  const minDrops = rates?.vehicleTypes.find((t) => t.code === vehicleTypeCode)?.minDrops ?? null;
  return minDrops === null ? null : { drops, minDrops, belowMinimum: drops < minDrops };
};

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

// ── D-75 W11 dispatch wizard (pure) ──

/**
 * The assignment a checklist was confirmed for: shipments + vehicle + driver + carrier → 31-bit
 * number (fits the Int column). Any change makes the stored confirmation stale.
 */
export const assignmentHash = (t: {
  vehicleId: string | null;
  driverId: string | null;
  carrierId: string | null;
  shipments: readonly { shipmentId: string }[];
}): number => {
  const key = [
    t.vehicleId ?? '-',
    t.driverId ?? '-',
    t.carrierId ?? '-',
    ...t.shipments.map((s) => s.shipmentId).sort(),
  ].join('|');
  return (
    Number.parseInt(createHash('sha256').update(key).digest('hex').slice(0, 8), 16) & 0x7fffffff
  );
};

export interface FitIssue {
  code: string;
  message: string;
}

/** W11.03 fit check: capacity, cold chain, carrier routes, status, app-driver documents. */
export const fitIssues = (i: {
  shipments: readonly {
    shipmentNo: string;
    weightKg: number;
    coldRequired: boolean;
    routeId: string | null;
  }[];
  routeId: string | null;
  vehicle: {
    capacityKg: number;
    refrigerated: boolean;
    status: string;
    eligible: boolean;
    coldEligible: boolean;
    /** D-75 W18.02 (null = not set: not checked). */
    capacityM3?: number | null;
    coldCapacityKg?: number | null;
  } | null;
  /** Outer volume of the sized packages (m³); null = none sized yet. */
  loadM3?: number | null;
  driver: { status: string; appUser: boolean; eligible: boolean; coldEligible: boolean } | null;
  carrier: { status: string; coldCapable: boolean; routeIds: readonly string[] } | null;
}): FitIssue[] => {
  const out: FitIssue[] = [];
  const kg = i.shipments.reduce((n, s) => n + s.weightKg, 0);
  const cold = i.shipments.some((s) => s.coldRequired);
  const { vehicle: v, driver: d, carrier: c } = i;
  if (v !== null) {
    if (v.status !== 'ACTIVE')
      out.push({ code: 'VEHICLE_NOT_ACTIVE', message: `The vehicle is ${v.status}` });
    if (kg > v.capacityKg)
      out.push({
        code: 'OVER_CAPACITY',
        message: `${String(Math.round(kg))} kg is over the vehicle capacity ${String(v.capacityKg)} kg`,
      });
    if (cold && !v.refrigerated)
      out.push({
        code: 'VEHICLE_NOT_COLD',
        message: 'Cold-chain goods need a refrigerated vehicle',
      });
    const m3 = i.loadM3 ?? null;
    if (m3 !== null && v.capacityM3 != null && m3 > v.capacityM3)
      out.push({
        code: 'OVER_VOLUME',
        message: `${m3.toFixed(1)} m³ is over the vehicle volume ${String(v.capacityM3)} m³`,
      });
    const coldKg = i.shipments.reduce((n, s) => n + (s.coldRequired ? s.weightKg : 0), 0);
    if (cold && v.refrigerated && v.coldCapacityKg != null && coldKg > v.coldCapacityKg)
      out.push({
        code: 'OVER_COLD_CAPACITY',
        message: `${String(Math.round(coldKg))} kg of cold goods is over the cold compartment ${String(v.coldCapacityKg)} kg`,
      });
  }
  if (d !== null) {
    if (d.status !== 'ACTIVE')
      out.push({ code: 'DRIVER_NOT_ACTIVE', message: `The driver is ${d.status}` });
    // D-67: documents are checked only for app drivers (and then for the vehicle too).
    if (d.appUser && (!d.eligible || (cold && !d.coldEligible)))
      out.push({
        code: 'DRIVER_INELIGIBLE',
        message: 'The driver is not cleared for this trip (documents)',
      });
    if (d.appUser && v !== null && (!v.eligible || (cold && !v.coldEligible)))
      out.push({
        code: 'VEHICLE_INELIGIBLE',
        message: 'The vehicle is not cleared for this trip (documents)',
      });
  }
  if (c !== null) {
    if (c.status !== 'ACTIVE')
      out.push({ code: 'CARRIER_NOT_ACTIVE', message: `The carrier is ${c.status}` });
    if (cold && !c.coldCapable && v?.refrigerated !== true)
      out.push({
        code: 'CARRIER_NOT_COLD',
        message: 'The carrier does not carry cold-chain goods',
      });
    const routes = new Set(
      i.shipments.map((s) => s.routeId ?? i.routeId).filter((r) => r !== null),
    );
    if (c.routeIds.length > 0 && [...routes].some((r) => !c.routeIds.includes(r)))
      out.push({
        code: 'CARRIER_ROUTE',
        message: 'The carrier does not serve every route of this trip',
      });
  }
  return out;
};

export interface ChecklistFact {
  shipmentNo: string;
  leg: number;
  holdActive: boolean;
  paid: boolean;
  qcPassedAt: Date | null;
  invoiceDocNo: string | null;
  invoiceMatchesPacked: boolean;
  ewayRequired: boolean;
  eway: { refNo: string | null; validUntil: Date | null } | null;
}

export interface ChecklistItem {
  key: 'PAYMENT' | 'QA_RELEASE' | 'PACKING_QC' | 'INVOICE' | 'EWAY_BILL' | 'FIT';
  label: string;
  ok: boolean;
  /** false = shown only (the invoice is re-issued at depart when the packed lines changed). */
  blocking: boolean;
  state: string;
  failing: string[];
}

/**
 * W11.05 checklist. E-way bill: an ACTIVE reference valid until departure + route transit (the
 * leg-2 check too). Invoice: never blocks (depart issues or re-issues it); re-delivery legs keep
 * the leg-1 invoice.
 */
export const checklistItems = (
  facts: readonly ChecklistFact[],
  o: { departAt: Date; transitMinutes: number | null; fit: readonly FitIssue[] },
): ChecklistItem[] => {
  const failing = (bad: (f: ChecklistFact) => boolean) =>
    facts.filter(bad).map((f) => f.shipmentNo);
  const item = (
    key: ChecklistItem['key'],
    label: string,
    bad: string[],
    okState: string,
    badState: string,
    blocking = true,
  ): ChecklistItem => ({
    key,
    label,
    ok: bad.length === 0,
    blocking,
    state: bad.length === 0 ? okState : badState,
    failing: bad,
  });
  const needBy = new Date(o.departAt.getTime() + (o.transitMinutes ?? 0) * 60_000);
  const eway = facts.filter((f) => f.ewayRequired);
  const reissue = failing(
    (f) => f.leg === 1 && (f.invoiceDocNo === null || !f.invoiceMatchesPacked),
  );
  return [
    item(
      'PAYMENT',
      'Prepaid payment confirmed',
      failing((f) => !f.paid),
      'CONFIRMED',
      'AWAITING_PAYMENT',
    ),
    item(
      'QA_RELEASE',
      'QA release',
      failing((f) => f.holdActive),
      'RELEASED',
      'ON_HOLD',
    ),
    item(
      'PACKING_QC',
      'Packing & QC',
      failing((f) => f.qcPassedAt === null),
      'PASSED',
      'NOT_PASSED',
    ),
    {
      ...item('INVOICE', 'GST invoice', [], 'ISSUED', 'ISSUED', false),
      state: reissue.length === 0 ? 'ISSUED' : 'REISSUED_AT_DEPART',
      failing: reissue,
    },
    eway.length === 0
      ? item('EWAY_BILL', 'E-way bill', [], 'NOT_REQUIRED', 'NOT_REQUIRED')
      : item(
          'EWAY_BILL',
          'E-way bill',
          eway
            .filter((f) => f.eway?.validUntil == null || f.eway.validUntil < needBy)
            .map((f) => f.shipmentNo),
          'ENTERED',
          'MISSING_OR_EXPIRING',
        ),
    {
      ...item(
        'FIT',
        'Vehicle fit check',
        o.fit.map((x) => x.code),
        'PASSED',
        'FAILED',
      ),
    },
  ];
};

/**
 * W11.06 scan-out per shipment. `lastOpen` = no other not-yet-departed trip carries it: then every
 * package must be loaded somewhere (a shipment split over two trucks), else at least one here.
 */
export const scanOutState = (
  tripId: string,
  shipments: readonly { id: string; shipmentNo: string; lastOpen: boolean }[],
  packages: readonly { shipmentId: string; loadedTripId: string | null }[],
) => {
  const rows = shipments.map((s) => {
    const mine = packages.filter((p) => p.shipmentId === s.id);
    const here = mine.filter((p) => p.loadedTripId === tripId).length;
    const loaded = mine.filter((p) => p.loadedTripId !== null).length;
    const done = mine.length > 0 && (s.lastOpen ? loaded === mine.length : here > 0);
    return {
      shipmentId: s.id,
      shipmentNo: s.shipmentNo,
      total: mine.length,
      loadedHere: here,
      loadedElsewhere: loaded - here,
      done,
    };
  });
  return {
    complete: rows.length > 0 && rows.every((r) => r.done),
    total: rows.reduce((n, r) => n + r.total, 0),
    loaded: rows.reduce((n, r) => n + r.loadedHere + r.loadedElsewhere, 0),
    shipments: rows,
  };
};

// ── D-75 W18 fleet (pure) ──

/** Outer volume of a package in m³ (null when any side is missing). */
export const packageM3 = (p: {
  lengthCm: { toString(): string } | null;
  widthCm: { toString(): string } | null;
  heightCm: { toString(): string } | null;
}): number | null =>
  p.lengthCm === null || p.widthCm === null || p.heightCm === null
    ? null
    : (Number(p.lengthCm.toString()) *
        Number(p.widthCm.toString()) *
        Number(p.heightCm.toString())) /
      1_000_000;

/** A cold box: a temperature range or a cold shipper asset. */
export const isColdPackage = (p: { tempMaxC: unknown; shipperTag: string | null }) =>
  p.tempMaxC !== null || p.shipperTag !== null;

const pct = (n: number, cap: number | null) =>
  cap === null || cap <= 0 ? null : Math.round((n / cap) * 100);
const round1 = (n: number) => Math.round(n * 10) / 10;

/** W18.04 load plan totals: weight (planned kg) and volume (sized boxes) vs the vehicle, cold vs ambient boxes. */
export const loadPlanTotals = (i: {
  shipments: readonly { weightKg: number; coldRequired: boolean }[];
  packages: readonly { m3: number | null; cold: boolean }[];
  vehicle: { capacityKg: number; capacityM3: number | null; coldCapacityKg: number | null } | null;
}) => {
  const kg = i.shipments.reduce((n, s) => n + s.weightKg, 0);
  const coldKg = i.shipments.reduce((n, s) => n + (s.coldRequired ? s.weightKg : 0), 0);
  const sized = i.packages.filter((p) => p.m3 !== null);
  const m3 = sized.reduce((n, p) => n + (p.m3 ?? 0), 0);
  const cold = i.packages.filter((p) => p.cold).length;
  const v = i.vehicle;
  return {
    weight: {
      kg: round1(kg),
      capacityKg: v?.capacityKg ?? null,
      pct: pct(kg, v?.capacityKg ?? null),
    },
    volume: {
      m3: sized.length === 0 ? null : Math.round(m3 * 100) / 100,
      capacityM3: v?.capacityM3 ?? null,
      pct: sized.length === 0 ? null : pct(m3, v?.capacityM3 ?? null),
      unsizedPackages: i.packages.length - sized.length,
    },
    cold: {
      kg: round1(coldKg),
      capacityKg: v?.coldCapacityKg ?? null,
      pct: pct(coldKg, v?.coldCapacityKg ?? null),
    },
    packages: { total: i.packages.length, cold, ambient: i.packages.length - cold },
  };
};

/**
 * W18.05 reorder: `sequence` = the current stop indexes (0-based) in the new order; it must use
 * every stop once. Returns the stops in that order and the shipments in drop order.
 */
export const reorderStops = <T extends { shipmentId?: string | null }>(
  stops: readonly T[],
  sequence: readonly number[],
): { stops: T[]; shipmentOrder: string[] } | null => {
  if (sequence.length !== stops.length || new Set(sequence).size !== sequence.length) return null;
  const out: T[] = [];
  for (const i of sequence) {
    const s = stops[i];
    if (s === undefined) return null;
    out.push(s);
  }
  return {
    stops: out,
    shipmentOrder: [...new Set(out.flatMap((s) => (s.shipmentId == null ? [] : [s.shipmentId])))],
  };
};

export type LegOutcome = 'DELIVERED' | 'FAILED' | 'PENDING';

/**
 * W18.08 / W18.09 outcome of one shipment's leg on a trip. A later leg exists → this one failed and
 * the goods came back; the latest leg follows the shipment status. Failed counts as returned once it
 * has a REATTEMPT / RETURN decision (or the shipment is back at the warehouse).
 */
export const legOutcome = (i: {
  status: string;
  laterLeg: boolean;
  decision: string | null;
}): { outcome: LegOutcome; returned: boolean } => {
  if (i.laterLeg) return { outcome: 'FAILED', returned: true };
  if (i.status === 'DELIVERED' || i.status === 'FULFILLED')
    return { outcome: 'DELIVERED', returned: false };
  if (i.status === 'RETURNED_TO_WAREHOUSE') return { outcome: 'FAILED', returned: true };
  if (i.status === 'DELIVERY_FAILED') return { outcome: 'FAILED', returned: i.decision !== null };
  return { outcome: 'PENDING', returned: false };
};

/** W18.09 reconciliation: difference = loaded − delivered − returned (packages and shipments). */
export const closureTotals = (
  rows: readonly { packages: number; outcome: LegOutcome; returned: boolean }[],
) => {
  const sum = (f: (r: (typeof rows)[number]) => boolean, w: (r: (typeof rows)[number]) => number) =>
    rows.filter(f).reduce((n, r) => n + w(r), 0);
  const all = () => true;
  const totals = (w: (r: (typeof rows)[number]) => number) => {
    const loaded = sum(all, w);
    const delivered = sum((r) => r.outcome === 'DELIVERED', w);
    const failed = sum((r) => r.outcome === 'FAILED', w);
    const returned = sum((r) => r.outcome === 'FAILED' && r.returned, w);
    const pending = sum((r) => r.outcome === 'PENDING', w);
    return {
      loaded,
      delivered,
      failed,
      returned,
      pending,
      difference: loaded - delivered - returned,
    };
  };
  const packages = totals((r) => r.packages);
  const shipments = totals(() => 1);
  return { packages, shipments, balanced: packages.difference === 0 && shipments.difference === 0 };
};
