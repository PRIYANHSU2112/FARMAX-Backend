/**
 * Serving rules of a booking (D-73, rule 21): why it is stopped, how long it was stopped in a day,
 * and what a vendor cancellation refunds. Pure functions (unit-tested).
 */

/** Why a SCHEDULED / LIVE booking is stopped. The ad resumes only when none is left. */
export const PAUSE_CAUSES = [
  'STOCK_OUT',
  'PRODUCT',
  'RECALL',
  'LICENCE',
  'CREATIVE',
  'PLACEMENT',
  'AUDIENCE',
  'ADMIN',
] as const;
export type PauseCause = (typeof PAUSE_CAUSES)[number];

/** Caused by FarmX, not the vendor: these minutes count as under-delivery (owner to confirm). */
export const PLATFORM_CAUSES: ReadonlySet<string> = new Set(['PLACEMENT', 'ADMIN', 'AUDIENCE']);

/** Causes the system recomputes; ADMIN is set and cleared only by staff. */
export const SYSTEM_CAUSES: readonly PauseCause[] = PAUSE_CAUSES.filter((c) => c !== 'ADMIN');

/** A day stopped this long is credited in full. */
export const CREDIT_DOWN_MINUTES = 12 * 60;

/** Timeline actions that change the serving causes (the downtime replay reads only these). */
export const SERVING_ACTIONS = ['SERVING_PAUSED', 'SERVING_RESUMED', 'SERVING_CAUSES'] as const;

export interface CauseChange {
  at: Date;
  /** The full set of causes after the change (empty = serving). */
  causes: readonly string[];
}

export interface Downtime {
  total: number;
  /** Minutes stopped by FarmX-side causes only (no vendor-side cause at the same time). */
  platform: number;
  byCause: Record<string, number>;
}

/**
 * Minutes in [from, to) the ad was stopped, replaying the cause changes (sorted by time). `before`
 * is the set in force at `from`. A minute with two causes counts for each cause, once in total.
 */
export function downtime(
  before: readonly string[],
  changes: readonly CauseChange[],
  from: Date,
  to: Date,
): Downtime {
  const out: Downtime = { total: 0, platform: 0, byCause: {} };
  let causes = before;
  let at = from.getTime();
  const add = (until: number) => {
    const minutes = Math.max(0, Math.round((until - at) / 60_000));
    if (minutes === 0 || causes.length === 0) return;
    out.total += minutes;
    if (causes.every((c) => PLATFORM_CAUSES.has(c))) out.platform += minutes;
    for (const c of causes) out.byCause[c] = (out.byCause[c] ?? 0) + minutes;
  };
  for (const change of changes) {
    const t = change.at.getTime();
    if (t >= to.getTime()) break;
    if (t > at) {
      add(t);
      at = t;
    }
    causes = change.causes;
  }
  add(to.getTime());
  return out;
}

/**
 * Share a vendor cancellation refunds (guide rule 19): ≥ 7 days before the start 90 %, 2–6 days
 * 50 %, under 48 h or once live nothing. `startsAt` = 00:00 IST of the first day.
 */
export function cancelShare(
  startsAt: Date,
  now: Date,
  wentLive: boolean,
): { tier: 'EARLY' | 'LATE' | 'NONE'; percent: number } {
  const hours = (startsAt.getTime() - now.getTime()) / 3_600_000;
  if (wentLive || hours < 48) return { tier: 'NONE', percent: 0 };
  return hours >= 7 * 24 ? { tier: 'EARLY', percent: 90 } : { tier: 'LATE', percent: 50 };
}

/** 00:00 IST of a `YYYY-MM-DD` day as an instant. */
export const istMidnight = (day: string): Date => new Date(`${day}T00:00:00+05:30`);
