import { istAt, istDay } from '../../adapters/clock.js';

/** Selling node not known (payable without a warehouse). */
export const ZERO_NODE = '00000000-0000-0000-0000-000000000000';
/** Forecast and seasonal index need a year of weekly sales (seasonal-naive looks 52 weeks back). */
export const MIN_WEEKS = 52;
/** A territory × month cell is shown only when at least this many distinct farms bought (privacy). */
export const MIN_FARMS = 25;
export const HORIZON_WEEKS = 12;
export const HISTORY_WEEKS = 26;
export const REPLENISH_WEEKS = 4;
export const EXPORT_TTL_MS = 24 * 3_600_000;
export const EXPORT_MAX_ROWS = 10_000;

const DAY_MS = 86_400_000;

export const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** Monday of the week holding this day (ISO weeks, like Postgres `date_trunc('week')`). */
export const mondayOf = (day: string): string => {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addDays(day, -((dow + 6) % 7));
};

export const monthStart = (day: string): string => `${day.slice(0, 7)}-01`;
export const addMonths = (month: string, n: number): string => {
  const [y = 2000, m = 1] = month.split('-').map(Number);
  const i = y * 12 + (m - 1) + n;
  return `${String(Math.floor(i / 12))}-${String((i % 12) + 1).padStart(2, '0')}`;
};

export type Confidence = 'HIGH' | 'MEDIUM' | 'LOW';
export const confidenceOf = (weeks: number): Confidence => (weeks >= 104 ? 'HIGH' : weeks >= MIN_WEEKS ? 'MEDIUM' : 'LOW');

/**
 * Complete weeks from the first sale week (or `from`) up to the week before `thisMonday`, zeros
 * filled. The current week is partial and left out.
 */
export function weeklySeries(rows: readonly { weekStart: string; qty: number }[], thisMonday: string, from?: string): { start: string | null; values: number[] } {
  const byWeek = new Map<string, number>();
  for (const r of rows) if (r.weekStart < thisMonday && (from === undefined || r.weekStart >= from)) byWeek.set(r.weekStart, (byWeek.get(r.weekStart) ?? 0) + r.qty);
  if (byWeek.size === 0 && from === undefined) return { start: null, values: [] };
  const start = from ?? [...byWeek.keys()].sort()[0] ?? thisMonday;
  const values: number[] = [];
  for (let w = start; w < thisMonday; w = addDays(w, 7)) values.push(Math.max(0, byWeek.get(w) ?? 0));
  return { start, values };
}

const quantile = (sorted: readonly number[], p: number): number => {
  if (sorted.length === 0) return 0;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return (sorted[lo] ?? 0) + ((sorted[hi] ?? 0) - (sorted[lo] ?? 0)) * (i - lo);
};

export interface ForecastMath {
  /** In-sample seasonal-naive value per week (null for the first 52 weeks). */
  fitted: (number | null)[];
  ahead: number[];
  /** 80 % interval from the 10th / 90th percentile of past seasonal errors; null under 8 errors. */
  low: (number | null)[];
  high: (number | null)[];
  /** 100 − WAPE over the last 13 weeks that have a fitted value; null when nothing sold there. */
  accuracyPct: number | null;
}

/** Seasonal-naive: a week is expected to sell what the same week sold last year. Needs ≥ 52 weeks. */
export function seasonalNaive(values: readonly number[], horizon = HORIZON_WEEKS): ForecastMath | null {
  const n = values.length;
  if (n < MIN_WEEKS) return null;
  const fitted = values.map((_, t) => (t >= 52 ? (values[t - 52] ?? 0) : null));
  const errors = values.flatMap((y, t) => (t >= 52 ? [y - (values[t - 52] ?? 0)] : [])).sort((a, b) => a - b);
  const ahead = Array.from({ length: horizon }, (_, h) => values[n - 52 + h] ?? 0);
  const banded = errors.length >= 8;
  const lo = quantile(errors, 0.1);
  const hi = quantile(errors, 0.9);
  const recent = values.map((y, t) => ({ y, f: fitted[t] })).slice(-13).filter((p): p is { y: number; f: number } => p.f !== null && p.f !== undefined);
  const sold = recent.reduce((s, p) => s + p.y, 0);
  const accuracyPct = recent.length === 0 || sold === 0 ? null : Math.max(0, Math.round(100 * (1 - recent.reduce((s, p) => s + Math.abs(p.y - p.f), 0) / sold)));
  return {
    fitted,
    ahead,
    low: ahead.map((f) => (banded ? Math.max(0, Math.round(f + lo)) : null)),
    high: ahead.map((f) => (banded ? Math.max(0, Math.round(f + hi)) : null)),
    accuracyPct,
  };
}

/** Units on hand ÷ expected units per week over the next 4 weeks (1 decimal); null when nothing is expected. */
export const weeksOfCover = (stock: number | null, ahead: readonly number[]): number | null => {
  if (stock === null) return null;
  const next = ahead.slice(0, REPLENISH_WEEKS);
  const perWeek = next.reduce((s, v) => s + v, 0) / Math.max(1, next.length);
  return perWeek <= 0 ? null : Math.round((stock / perWeek) * 10) / 10;
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Monthly seasonal index (100 = an average month) from complete months; null under 12 months or
 * when nothing sold. Months without sales inside the span count as 0.
 */
export function seasonalIndex(rows: readonly { month: string; qty: number }[], thisMonth: string): { month: string; index: number }[] | null {
  const byMonth = new Map<string, number>();
  for (const r of rows) if (r.month < thisMonth) byMonth.set(r.month, (byMonth.get(r.month) ?? 0) + r.qty);
  const first = [...byMonth.keys()].sort()[0];
  if (first === undefined) return null;
  const span: { month: string; qty: number }[] = [];
  for (let m = first; m < thisMonth; m = addMonths(m, 1)) span.push({ month: m, qty: Math.max(0, byMonth.get(m) ?? 0) });
  if (span.length < 12) return null;
  const mean = span.reduce((s, r) => s + r.qty, 0) / span.length;
  if (mean <= 0) return null;
  return MONTHS.map((label, i) => {
    const of = span.filter((r) => Number(r.month.slice(5, 7)) === i + 1);
    const avg = of.reduce((s, r) => s + r.qty, 0) / Math.max(1, of.length);
    return { month: label, index: Math.round((100 * avg) / mean) };
  });
}

/** Territory cell: units when enough distinct farms bought, else null (suppressed). */
export const cell = (qty: number, farms: number): number | null => (farms >= MIN_FARMS ? qty : null);

// ── reports ──

export type Frequency = 'DAILY' | 'WEEKLY' | 'MONTHLY';
const RUN_AT = '07:00';

/** Next run after `now`: 07:00 IST daily, Mondays (weekly) or the 1st (monthly). */
export function nextRunAt(frequency: Frequency, now: Date = new Date()): Date {
  let day = istDay(now);
  for (let i = 0; i < 40; i += 1) {
    const at = istAt(day, RUN_AT);
    const ok = frequency === 'DAILY' || (frequency === 'WEEKLY' ? mondayOf(day) === day : day.endsWith('-01'));
    if (ok && at > now) return at;
    day = addDays(day, 1);
  }
  return istAt(day, RUN_AT);
}

/** The period a report covers: the previous full month (monthly), the last 1 / 7 days before today (daily / weekly), the last 30 days up to today (on demand). IST days, `to` exclusive. */
export function periodOf(frequency: Frequency | 'ON_DEMAND', today: string = istDay()): { from: string; to: string; month: string } {
  const prevMonth = addMonths(today.slice(0, 7), -1);
  if (frequency === 'MONTHLY') return { from: `${prevMonth}-01`, to: `${today.slice(0, 7)}-01`, month: prevMonth };
  const days = frequency === 'DAILY' ? 1 : 7;
  if (frequency === 'ON_DEMAND') return { from: addDays(today, -29), to: addDays(today, 1), month: prevMonth };
  return { from: addDays(today, -days), to: today, month: prevMonth };
}

const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'ymail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'rediffmail.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'mail.com', 'zoho.com', 'yandex.com']);

/** The company domain a schedule may send to (from the vendor's contact email); null for free-mail or none. */
export const companyDomain = (email: string | null | undefined): string | null => {
  const d = email?.trim().toLowerCase().split('@')[1];
  return d === undefined || d === '' || FREE_MAIL.has(d) ? null : d;
};

/** Recipients that are neither a portal user of this vendor nor at its company domain. */
export const disallowedRecipients = (recipients: readonly string[], members: ReadonlySet<string>, domain: string | null): string[] =>
  recipients.filter((r) => {
    const e = r.trim().toLowerCase();
    return !members.has(e) && (domain === null || e.split('@')[1] !== domain);
  });
