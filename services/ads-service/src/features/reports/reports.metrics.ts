/** Report maths (pure, unit-tested): rates, comparison periods and report schedule times. */
import { addDays, istDay } from '../../adapters/clock.js';

export type Cadence = 'WEEKLY' | 'MONTHLY';

/** num ÷ den rounded to `dp` decimals; null when there is nothing to divide by. */
export const ratio = (num: number | bigint, den: number | bigint, dp = 4): number | null => {
  const d = Number(den);
  if (d === 0) return null;
  const f = 10 ** dp;
  return Math.round((Number(num) / d) * f) / f;
};

/** Number of IST days in [from, to]. */
export const dayCount = (from: string, to: string): number =>
  Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;

/** The same number of days just before [from, to] ("vs last period"). */
export const previousRange = (from: string, to: string) => {
  const n = dayCount(from, to);
  return { from: addDays(from, -n), to: addDays(from, -1) };
};

/** 07:00 IST of a day. */
const sevenAm = (day: string) => new Date(`${day}T07:00:00+05:30`);

/** Next run strictly after `after`: Mondays 07:00 IST (weekly) or the 1st 07:00 IST (monthly). */
export function nextRunAt(cadence: Cadence, after: Date): Date {
  const today = istDay(after);
  if (cadence === 'WEEKLY') {
    const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
    const monday = addDays(today, (8 - dow) % 7);
    const at = sevenAm(monday);
    return at > after ? at : sevenAm(addDays(monday, 7));
  }
  const first = `${today.slice(0, 8)}01`;
  if (sevenAm(first) > after) return sevenAm(first);
  const [y, m] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  const next =
    m === 12 ? `${String(y + 1)}-01-01` : `${String(y)}-${String(m + 1).padStart(2, '0')}-01`;
  return sevenAm(next);
}

/** The period a run reports on: the last full week (Mon–Sun) or month before the run day (IST). */
export function periodBefore(cadence: Cadence, runAt: Date): { from: string; to: string } {
  const to = addDays(istDay(runAt), -1);
  return cadence === 'WEEKLY' ? { from: addDays(to, -6), to } : { from: `${to.slice(0, 8)}01`, to };
}
