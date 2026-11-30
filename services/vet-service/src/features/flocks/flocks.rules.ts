import { addDays, daysBetween } from '../../middleware/http.js';
import type { AdjustmentInput } from './flocks.types.js';

/**
 * Pure flock rules (no I/O; unit-tested). Dates are `YYYY-MM-DD` strings in IST, so string
 * comparison is date comparison.
 */

/** Signed ledger delta of an entry: losses and transfers out are negative. */
export const deltaOf = (input: AdjustmentInput): number => {
  switch (input.type) {
    case 'MORTALITY':
    case 'CULL':
    case 'SALE':
    case 'TRANSFER_OUT':
      return -(input.count ?? 0);
    case 'TRANSFER_IN':
      return input.count ?? 0;
    case 'CORRECTION':
      return input.delta ?? 0;
  }
};

/** Age on `day`: days, and week of age (week 1 = days 0–6), e.g. "Day 18", "Week 34". */
export const ageOn = (placedOn: string, ageAtPlacementDays: number, day: string) => {
  const ageDays = ageAtPlacementDays + Math.max(0, daysBetween(placedOn, day));
  return { ageDays, ageWeek: Math.floor(ageDays / 7) + 1 };
};

/** `placedOn ≤ date ≤ today` (IST). Returns the problem, or null when the date is fine. */
export const dateProblem = (date: string, placedOn: string, today: string): string | null => {
  if (date > today) return 'cannot be in the future';
  if (date < placedOn) return `cannot be before the flock was placed (${placedOn})`;
  return null;
};

/** Ledger totals of one day (what the repository aggregates). */
export interface LedgerDay {
  date: string;
  /** Σ delta of every entry of the day. */
  delta: number;
  /** Deaths = −Σ delta of MORTALITY rows and of CORRECTIONs of MORTALITY. */
  deaths: number;
  /** A MORTALITY row (or a correction of one) exists for the day; otherwise deaths are unknown. */
  mortalityLogged: boolean;
}

export interface TrendDay {
  date: string;
  /** null = not logged that day. */
  deaths: number | null;
  /** deaths ÷ birds alive at the START of the day × 100. */
  mortalityPct: number | null;
  /** Birds alive at the end of the day: initialStrength + Σ delta up to and including the day. */
  birdsAtDayEnd: number;
  eggs: number | null;
  /** eggs ÷ birdsAtDayEnd × 100 (the count as of that date, never today's); null if ≤ 0 birds. */
  henDayPct: number | null;
}

export interface TrendSummary {
  mortality: {
    /** The latest logged day's rate (C-21c "0.25% / day"). */
    latestPct: number | null;
    averagePct: number | null;
    /** Later half of the logged days vs the earlier half (≥ 10 % change, ≥ 1 bird). */
    direction: 'UP' | 'DOWN' | 'FLAT' | null;
  };
  /** C-21c "Hen-day egg production 91% → 86% (-5%)": first → last logged day. */
  henDay: { first: number; last: number; delta: number } | null;
}

const round = (value: number, places: number): number => {
  const f = 10 ** places;
  return Math.round(value * f) / f;
};

const avg = (values: readonly number[]): number =>
  values.reduce((sum, v) => sum + v, 0) / values.length;

const summarize = (days: readonly TrendDay[]): TrendSummary => {
  const logged = days.filter(
    (d): d is TrendDay & { deaths: number; mortalityPct: number } =>
      d.deaths !== null && d.mortalityPct !== null,
  );
  let direction: TrendSummary['mortality']['direction'] = null;
  if (logged.length >= 2) {
    const half = Math.floor(logged.length / 2);
    const early = avg(logged.slice(0, half).map((d) => d.deaths));
    const late = avg(logged.slice(logged.length - half).map((d) => d.deaths));
    const diff = late - early;
    direction = Math.abs(diff) < Math.max(1, early * 0.1) ? 'FLAT' : diff > 0 ? 'UP' : 'DOWN';
  }
  const laying = days.filter((d): d is TrendDay & { henDayPct: number } => d.henDayPct !== null);
  const first = laying[0];
  const last = laying.at(-1);
  return {
    mortality: {
      latestPct: logged.at(-1)?.mortalityPct ?? null,
      averagePct: logged.length === 0 ? null : round(avg(logged.map((d) => d.mortalityPct)), 3),
      direction,
    },
    henDay:
      first === undefined || last === undefined
        ? null
        : {
            first: first.henDayPct,
            last: last.henDayPct,
            delta: round(last.henDayPct - first.henDayPct, 1),
          },
  };
};

/**
 * Daily mortality and hen-day % from `from` to `to` (inclusive). `deltaBefore` = Σ delta of every
 * entry dated before `from`, so the counts are the counts AS OF each date (backdated corrections
 * land on the day they belong to).
 */
export const buildTrend = (input: {
  from: string;
  to: string;
  initialStrength: number;
  deltaBefore: number;
  days: readonly LedgerDay[];
  eggs: ReadonlyMap<string, number>;
}): { days: TrendDay[]; summary: TrendSummary } => {
  const byDate = new Map(input.days.map((d) => [d.date, d]));
  let count = input.initialStrength + input.deltaBefore;
  const out: TrendDay[] = [];
  for (let date = input.from; date <= input.to; date = addDays(date, 1)) {
    const ledger = byDate.get(date);
    const start = count;
    count += ledger?.delta ?? 0;
    const deaths = ledger?.mortalityLogged === true ? ledger.deaths : null;
    const eggs = input.eggs.get(date) ?? null;
    out.push({
      date,
      deaths,
      mortalityPct: deaths !== null && start > 0 ? round((deaths / start) * 100, 3) : null,
      birdsAtDayEnd: count,
      eggs,
      henDayPct: eggs !== null && count > 0 ? round((eggs / count) * 100, 1) : null,
    });
  }
  return { days: out, summary: summarize(out) };
};
