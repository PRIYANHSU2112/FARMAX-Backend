import { DateTime } from 'luxon';

/**
 * Working-time maths (D-73 ads review, D-55 support tickets, D-76 approvals SLA): pure,
 * DST-safe (windows are built from local wall-clock times in the calendar's IANA zone).
 * Non-working weekdays and holidays add no minutes; a clock that starts outside
 * working hours begins at the next opening. `null` calendar = 24×7 wall-clock minutes.
 */
export interface BusinessCalendar {
  timezone: string;
  /** weekday 0–6 (Sunday = 0); several windows per day allowed. */
  weekly: readonly { weekday: number; startMinute: number; endMinute: number }[];
  /** Local dates `YYYY-MM-DD` with no working time. */
  holidays: ReadonlySet<string>;
}

type Instant = DateTime;

/** Safety bound: a calendar with (almost) no working time never loops forever. */
const MAX_DAYS = 800;
const MINUTE_MS = 60_000;

interface Window {
  start: Instant;
  end: Instant;
}

/** The working windows of one local day (empty on holidays / closed weekdays). */
function windowsOf(day: Instant, cal: BusinessCalendar): Window[] {
  if (cal.holidays.has(day.toISODate() ?? '')) return [];
  const weekday = day.weekday % 7; // luxon: Mon=1 … Sun=7 → Sun=0
  return cal.weekly
    .filter((w) => w.weekday === weekday && w.endMinute > w.startMinute)
    .map((w) => ({ start: atMinute(day, w.startMinute), end: atMinute(day, w.endMinute) }))
    .sort((a, b) => a.start.toMillis() - b.start.toMillis());
}

const atMinute = (day: Instant, minute: number): Instant =>
  minute >= 1440
    ? day.plus({ days: 1 }).startOf('day')
    : day.set({ hour: Math.floor(minute / 60), minute: minute % 60, second: 0, millisecond: 0 });

const hasWorkingTime = (cal: BusinessCalendar): boolean =>
  cal.weekly.some((w) => w.endMinute > w.startMinute);

/** `start` + `minutes` of working time. */
export function addBusinessMinutes(
  start: Date,
  minutes: number,
  cal: BusinessCalendar | null,
): Date {
  if (minutes <= 0) return new Date(start);
  if (cal === null || !hasWorkingTime(cal)) return new Date(start.getTime() + minutes * MINUTE_MS);
  let cursor: Instant = DateTime.fromJSDate(start, { zone: cal.timezone });
  let remainingMs = minutes * MINUTE_MS;
  for (let i = 0; i < MAX_DAYS; i += 1) {
    for (const w of windowsOf(cursor.startOf('day'), cal)) {
      if (cursor >= w.end) continue;
      const from = cursor > w.start ? cursor : w.start;
      const available = w.end.toMillis() - from.toMillis();
      if (available >= remainingMs) return new Date(from.toMillis() + remainingMs);
      remainingMs -= available;
      cursor = w.end;
    }
    cursor = cursor.startOf('day').plus({ days: 1 });
  }
  return new Date(start.getTime() + minutes * MINUTE_MS); // degenerate calendar: wall clock
}

/** Working minutes between `from` and `to` (0 when to ≤ from). */
export function businessMinutesBetween(from: Date, to: Date, cal: BusinessCalendar | null): number {
  if (to <= from) return 0;
  if (cal === null || !hasWorkingTime(cal))
    return Math.floor((to.getTime() - from.getTime()) / MINUTE_MS);
  const end: Instant = DateTime.fromJSDate(to, { zone: cal.timezone });
  let cursor: Instant = DateTime.fromJSDate(from, { zone: cal.timezone });
  let totalMs = 0;
  for (let i = 0; i < MAX_DAYS && cursor < end; i += 1) {
    for (const w of windowsOf(cursor.startOf('day'), cal)) {
      const s = cursor > w.start ? cursor : w.start;
      const e = end < w.end ? end : w.end;
      if (e > s) totalMs += e.toMillis() - s.toMillis();
    }
    cursor = cursor.startOf('day').plus({ days: 1 });
  }
  return Math.floor(totalMs / MINUTE_MS);
}

const toMinute = (hhmm: string): number => {
  const [h = '0', m = '0'] = hhmm.split(':');
  return Number(h) * 60 + Number(m);
};

/** The rate card's review calendar (weekdays 1 = Monday … 7 = Sunday) as a BusinessCalendar. */
export const calendarOf = (card: {
  workingHours: { timezone: string; weekdays: number[]; start: string; end: string };
  holidays: string[];
}): BusinessCalendar => ({
  timezone: card.workingHours.timezone,
  weekly: card.workingHours.weekdays.map((d) => ({
    weekday: d % 7,
    startMinute: toMinute(card.workingHours.start),
    endMinute: toMinute(card.workingHours.end),
  })),
  holidays: new Set(card.holidays),
});

/**
 * D-76 #74 approvals clock: Monday–Saturday 09:30–18:30 India time, minus `holidays`
 * (comma-separated `YYYY-MM-DD`, env `SLA_HOLIDAYS`).
 */
export const approvalsCalendar = (holidays = ''): BusinessCalendar => ({
  timezone: 'Asia/Kolkata',
  weekly: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startMinute: 570, endMinute: 1110 })),
  holidays: new Set(
    holidays
      .split(',')
      .map((d) => d.trim())
      .filter((d) => d !== ''),
  ),
});

/** One working day of the approvals clock (09:30–18:30): the SLA when a queue has none of its own. */
export const WORKING_DAY_MINUTES = 540;
