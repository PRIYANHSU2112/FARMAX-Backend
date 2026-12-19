import type { Rates } from '../ratecards/index.js';
import type { TdsRule } from '../settings/index.js';

/** One priced trip's inputs (km from warehouse GPS points, outcomes from the driver's visits). */
export interface TripFacts {
  tripId: string;
  tripNo: string;
  gpsKm: number;
  plannedKm: number;
  largestGapMin: number;
  delivered: number;
  failed: number;
  drops: number;
  lostAssets: number;
  /** Minutes at each finished stop (arrived → handover or failure). */
  stopMinutes: readonly number[];
  rates: Rates | null;
}

export type LineType = 'BASE' | 'KM' | 'STOPS' | 'FAILED' | 'DROPS' | 'WAITING' | 'ASSET_LOSS';
export interface Line {
  type: LineType;
  label: string;
  tripId: string;
  rateCardId: string;
  qty: number;
  ratePaise: number;
  amountPaise: number;
}

export interface KmReview {
  kmLowPct: number;
  kmHighPct: number;
  maxGapMin: number;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Whole minutes between arriving at a stop and finishing it; null = it has no arrival or end. */
export const stopMinutes = (v: {
  status: string;
  arrivedAt: Date | null;
  occurredAt: Date | null;
  failedAt: Date | null;
}): number | null => {
  const end = v.status === 'DELIVERED' ? v.occurredAt : v.status === 'FAILED' ? v.failedAt : null;
  return v.arrivedAt === null || end === null
    ? null
    : Math.max(0, Math.floor((end.getTime() - v.arrivedAt.getTime()) / 60_000));
};

/**
 * Prices a day's trips (integer paise, HALF_UP). Paid km = trip GPS km to 0.1 km, never above the
 * shifts' odometer distance (the odometer also counts unpaid deadhead): over it, every trip's km is
 * scaled down. Km review: GPS below / above the planned route, or a long GPS gap. A trip with no
 * rate card is listed in `missingCard` (the statement goes ON_HOLD `NO_RATE_CARD`).
 */
export const priceTrips = (
  trips: readonly TripFacts[],
  odometerKm: number | null,
  review: KmReview,
) => {
  const gpsTotal = trips.reduce((n, t) => n + t.gpsKm, 0);
  const scale =
    odometerKm !== null && gpsTotal > odometerKm && gpsTotal > 0 ? odometerKm / gpsTotal : 1;
  const reasons = new Set<string>();
  if (scale < 1) reasons.add('ODOMETER_CAP');
  const lines: Line[] = [];
  const missingCard: string[] = [];
  let deciKmTotal = 0;
  for (const t of trips) {
    const deciKm = Math.round(t.gpsKm * scale * 10);
    deciKmTotal += deciKm;
    if (t.plannedKm > 0) {
      const pct = (t.gpsKm / t.plannedKm) * 100;
      if (pct < review.kmLowPct) reasons.add('KM_BELOW_PLAN');
      if (pct > review.kmHighPct) reasons.add('KM_ABOVE_PLAN');
    }
    if (t.largestGapMin > review.maxGapMin) reasons.add('GPS_GAP');
    const r = t.rates;
    if (r === null) {
      missingCard.push(t.tripNo);
      continue;
    }
    const line = (
      type: LineType,
      label: string,
      qty: number,
      ratePaise: number,
      amountPaise: number,
    ) => {
      lines.push({
        type,
        label,
        tripId: t.tripId,
        rateCardId: r.rateCardId,
        qty,
        ratePaise,
        amountPaise,
      });
    };
    line('BASE', `${t.tripNo} trip`, 1, r.basePerTripPaise, r.basePerTripPaise);
    line(
      'KM',
      `${t.tripNo} distance`,
      deciKm / 10,
      r.perKmPaise,
      Math.round((deciKm * r.perKmPaise) / 10),
    );
    if (t.delivered > 0)
      line(
        'STOPS',
        `${t.tripNo} deliveries`,
        t.delivered,
        r.perStopPaise,
        t.delivered * r.perStopPaise,
      );
    if (t.failed > 0)
      line(
        'FAILED',
        `${t.tripNo} attempted deliveries`,
        t.failed,
        r.perFailedStopPaise,
        t.failed * r.perFailedStopPaise,
      );
    if (t.drops > 0)
      line(
        'DROPS',
        `${t.tripNo} node drops`,
        t.drops,
        r.perTransferDropPaise,
        t.drops * r.perTransferDropPaise,
      );
    // D-80 P8: the free minutes count per stop, not for the trip.
    const waited = t.stopMinutes.reduce((n, m) => n + Math.max(0, m - r.waitingFreeMin), 0);
    if (waited > 0 && r.waitingPerHourPaise > 0)
      line(
        'WAITING',
        `${t.tripNo} waiting (minutes over ${String(r.waitingFreeMin)} per stop)`,
        waited,
        r.waitingPerHourPaise,
        Math.round((waited * r.waitingPerHourPaise) / 60),
      );
    if (t.lostAssets > 0)
      line(
        'ASSET_LOSS',
        `${t.tripNo} shipper / logger not returned`,
        t.lostAssets,
        r.assetLossPaise,
        -t.lostAssets * r.assetLossPaise,
      );
  }
  const sum = (pred: (l: Line) => boolean) =>
    lines.filter(pred).reduce((n, l) => n + l.amountPaise, 0);
  return {
    lines,
    grossPaise: sum((l) => l.type !== 'ASSET_LOSS'),
    deductionsPaise: sum((l) => l.type === 'ASSET_LOSS'),
    gpsKm: round1(gpsTotal),
    plannedKm: round1(trips.reduce((n, t) => n + t.plannedKm, 0)),
    paidKm: deciKmTotal / 10,
    kmReview: reasons.size > 0,
    kmReviewReasons: [...reasons],
    missingCard,
  };
};

export interface TdsResult {
  tdsPaise: number;
  ratePct: number;
  section: string;
  basis:
    | 'DISABLED'
    | 'EXEMPT_194C6'
    | 'BELOW_THRESHOLD'
    | 'SINGLE'
    | 'ANNUAL'
    | 'ANNUAL_CATCH_UP'
    | 'NO_INCOME';
}

/**
 * TDS on one statement (settings per driver type; the CA confirms them). Below both thresholds →
 * nothing. One payment over the single threshold → rate × base. Once the financial year's total
 * crosses the annual threshold → rate × the whole year minus TDS already deducted (the first
 * crossing catches up the earlier untaxed payments). Without a verified PAN the higher rate
 * applies; a 194C(6) declaration (with a verified PAN) → 0 %.
 */
export const tdsDue = (
  rule: TdsRule,
  who: { panVerified: boolean; exempt: boolean },
  basePaise: number,
  prev: { basePaise: number; tdsPaise: number },
): TdsResult => {
  const r = (tdsPaise: number, ratePct: number, basis: TdsResult['basis']): TdsResult => ({
    tdsPaise,
    ratePct,
    section: rule.section,
    basis,
  });
  if (!rule.enabled) return r(0, 0, 'DISABLED');
  if (basePaise <= 0) return r(0, 0, 'NO_INCOME');
  if (who.exempt && who.panVerified) return r(0, 0, 'EXEMPT_194C6');
  const rate = who.panVerified ? rule.rateWithPanPct : rule.rateWithoutPanPct;
  const total = prev.basePaise + basePaise;
  if (total > rule.annualThresholdPaise)
    return r(
      Math.max(0, Math.round((total * rate) / 100) - prev.tdsPaise),
      rate,
      prev.basePaise > rule.annualThresholdPaise ? 'ANNUAL' : 'ANNUAL_CATCH_UP',
    );
  if (basePaise > rule.singleThresholdPaise)
    return r(Math.round((basePaise * rate) / 100), rate, 'SINGLE');
  return r(0, rate, 'BELOW_THRESHOLD');
};

/** Payable never goes below zero: a negative day is carried to the next statement. */
export const totals = (s: {
  grossPaise: number;
  deductionsPaise: number;
  adjustmentsPaise: number;
  carryInPaise: number;
  tdsPaise: number;
}) => {
  const net = s.grossPaise + s.deductionsPaise + s.adjustmentsPaise + s.carryInPaise - s.tdsPaise;
  return net >= 0
    ? { payablePaise: net, carryForwardPaise: 0 }
    : { payablePaise: 0, carryForwardPaise: net };
};

/** Financial year (April–March) around a statement date (UTC date of an Asia/Kolkata day). */
export const fyRange = (date: Date): { from: Date; to: Date } => {
  const y = date.getUTCMonth() >= 3 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
  return { from: new Date(Date.UTC(y, 3, 1)), to: new Date(Date.UTC(y + 1, 3, 1)) };
};

export const statementNo = (driverId: string, date: string) =>
  `ES-${date.replaceAll('-', '').slice(2)}-${driverId.replaceAll('-', '').slice(-8).toUpperCase()}`;
