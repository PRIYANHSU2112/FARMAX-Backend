/** Pure calendar rules (no I/O; unit-tested). Times are "HH:mm" (24 h, warehouse timezone). */

export const minutes = (hhmm: string): number => {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

export interface ShiftTimes {
  startsAt: string;
  endsAt: string;
  overnight?: boolean;
  breakStartsAt?: string | null;
  breakEndsAt?: string | null;
}

/** Problems with a shift's times (empty = valid). */
export function shiftProblems(s: ShiftTimes): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  const start = minutes(s.startsAt);
  let end = minutes(s.endsAt);
  if (s.overnight === true) {
    if (end >= start)
      out.push({
        path: 'body.endsAt',
        message: 'an overnight shift ends the next day (before it starts)',
      });
    end += 24 * 60;
  } else if (end <= start) {
    out.push({
      path: 'body.endsAt',
      message: 'must be after startsAt (or mark the shift overnight)',
    });
  }
  const hasStart = s.breakStartsAt != null;
  const hasEnd = s.breakEndsAt != null;
  if (hasStart !== hasEnd)
    out.push({ path: 'body.breakEndsAt', message: 'give both break start and end' });
  if (hasStart && hasEnd && out.length === 0) {
    let bs = minutes(s.breakStartsAt ?? '00:00');
    let be = minutes(s.breakEndsAt ?? '00:00');
    if (bs < start) bs += 24 * 60;
    if (be <= bs) be += 24 * 60;
    if (bs < start || be > end || be <= bs)
      out.push({ path: 'body.breakStartsAt', message: 'the break must fall inside the shift' });
  }
  return out;
}

/** Is the local time `now` ("HH:mm") inside [opensAt, closesAt)? */
export const isWithin = (now: string, opensAt: string | null, closesAt: string | null): boolean =>
  opensAt !== null &&
  closesAt !== null &&
  minutes(now) >= minutes(opensAt) &&
  minutes(now) < minutes(closesAt);

/** D-78 C05: is the shift running at local ISO day `isoDay`, time "HH:mm"? An overnight shift belongs to its start day. */
export const shiftOnNow = (
  s: { startsAt: string; endsAt: string; overnight: boolean; isoDays: readonly number[] },
  isoDay: number,
  time: string,
): boolean =>
  s.overnight
    ? (s.isoDays.includes(isoDay) && minutes(time) >= minutes(s.startsAt)) ||
      (s.isoDays.includes(((isoDay + 5) % 7) + 1) && minutes(time) < minutes(s.endsAt))
    : s.isoDays.includes(isoDay) && isWithin(time, s.startsAt, s.endsAt);

/** D-77: one day's open window (local "HH:mm"); null = closed. */
export type OpenWindow = { opensAt: string; closesAt: string } | null;

/** D-77 working-hours clock for SLAs: weekly grid (index 0 = Monday) + dated overrides. */
export interface WorkCalendar {
  timeZone: string;
  week: readonly OpenWindow[];
  /** "YYYY-MM-DD" → window that day (null = closed holiday). */
  days: ReadonlyMap<string, OpenWindow>;
}

/** Fallback when a warehouse has no open weekday: Mon–Sat 09:30–18:30 (requirements PDF). */
export const DEFAULT_WEEK: readonly OpenWindow[] = [
  ...Array.from({ length: 6 }, () => ({ opensAt: '09:30', closesAt: '18:30' })),
  null,
];

const nextYmd = (ymd: string): string => {
  const [y = 0, m = 1, d = 1] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
};
const isoDayOf = (ymd: string): number => {
  const [y = 0, m = 1, d = 1] = ymd.split('-').map(Number);
  return ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1;
};

/**
 * `start` plus `mins` WORKING minutes on the calendar (time outside open windows does not count).
 * `midnight(ymd)` gives the UTC instant of local midnight (time.ts `localMidnight`), `today` the
 * local date of `start`. Gives up after 400 days (a calendar with no open day).
 */
export function addWorkingMinutes(
  start: Date,
  mins: number,
  cal: WorkCalendar,
  today: string,
  midnight: (ymd: string) => Date,
): Date {
  let left = Math.max(0, Math.round(mins));
  let ymd = today;
  for (let i = 0; i < 400; i += 1) {
    const w = cal.days.has(ymd) ? (cal.days.get(ymd) ?? null) : (cal.week[isoDayOf(ymd) - 1] ?? null);
    if (w !== null) {
      const base = midnight(ymd).getTime();
      const open = base + minutes(w.opensAt) * 60_000;
      const close = base + minutes(w.closesAt) * 60_000;
      const from = Math.max(open, start.getTime());
      if (from < close) {
        const avail = Math.floor((close - from) / 60_000);
        if (left <= avail) return new Date(from + left * 60_000);
        left -= avail;
      }
    }
    ymd = nextYmd(ymd);
  }
  return new Date(start.getTime() + mins * 60_000);
}
