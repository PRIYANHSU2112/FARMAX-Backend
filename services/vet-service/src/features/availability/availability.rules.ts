import type { ConsultMode } from '../../adapters/modes.js';
import { addDays } from '../../middleware/http.js';

/**
 * Pure availability rules (no I/O; unit-tested). IST has no daylight saving, so a local time is
 * always UTC + 05:30. Dates are `YYYY-MM-DD` in IST.
 */
const IST_OFFSET_MS = 330 * 60_000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** A stored weekly rule (minutes after IST midnight). */
export interface Rule {
  weekday: number;
  startMinute: number;
  endMinute: number;
  slotMinutes: number;
  modes: readonly ConsultMode[];
  validFrom: string | null;
  validTo: string | null;
}

/** "08:30" → 510; "24:00" → 1440. */
export const toMinute = (hhmm: string): number =>
  Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** 510 → "08:30". */
export const toHhmm = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** ISO weekday of a date: 1 = Monday … 7 = Sunday. */
export const isoWeekday = (date: string): number => {
  const d = new Date(`${date}T00:00:00.000Z`).getUTCDay();
  return d === 0 ? 7 : d;
};

/** IST wall-clock (date + minutes) → UTC instant. */
export const istToUtc = (date: string, minute: number): Date =>
  new Date(Date.parse(`${date}T00:00:00.000Z`) + minute * 60_000 - IST_OFFSET_MS);

/** UTC instant → IST date. */
export const istDateOf = (at: Date): string =>
  new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

/** Rule problems (path + message), e.g. two Monday windows that overlap in time and validity. */
export const ruleProblems = (rules: readonly Rule[]): { path: string; message: string }[] => {
  const problems: { path: string; message: string }[] = [];
  rules.forEach((r, i) => {
    if (r.startMinute >= r.endMinute)
      problems.push({ path: `body.rules.${i}.end`, message: 'must be after start' });
    else if (r.endMinute - r.startMinute < r.slotMinutes)
      problems.push({ path: `body.rules.${i}.slotMinutes`, message: 'is longer than the window' });
    if (r.validFrom !== null && r.validTo !== null && r.validFrom > r.validTo)
      problems.push({ path: `body.rules.${i}.validTo`, message: 'must be on or after validFrom' });
  });
  for (let i = 0; i < rules.length; i += 1)
    for (let j = i + 1; j < rules.length; j += 1) {
      const a = rules[i];
      const b = rules[j];
      if (a === undefined || b?.weekday !== a.weekday) continue;
      const timeOverlap = a.startMinute < b.endMinute && b.startMinute < a.endMinute;
      const validOverlap =
        (a.validFrom ?? '0000-01-01') <= (b.validTo ?? '9999-12-31') &&
        (b.validFrom ?? '0000-01-01') <= (a.validTo ?? '9999-12-31');
      if (timeOverlap && validOverlap)
        problems.push({
          path: `body.rules.${j}`,
          message: `overlaps rule ${i} on the same weekday`,
        });
    }
  return problems;
};

/** Everything needed to compute one vet's slots. */
export interface SlotContext {
  rules: readonly Rule[];
  /** The vet's own modes (a rule mode the vet does not offer is ignored). */
  vetModes: readonly ConsultMode[];
  timeOff: readonly { startsAt: Date; endsAt: Date }[];
  /** IST dates on which this vet does not work (global + their warehouse holidays). */
  holidays: ReadonlySet<string>;
  /** Booked / held time (phase 3); none yet. */
  busy?: readonly { start: Date; end: Date }[];
  now: Date;
  minLeadMinutes: number;
  horizonDays: number;
  /** Only slots offering this mode. */
  mode?: ConsultMode;
}

export interface Slot {
  /** UTC instant (ISO). */
  start: string;
  end: string;
  /** IST wall clock "HH:MM" (the chip text). */
  time: string;
  modes: ConsultMode[];
  available: boolean;
}

const overlaps = (start: Date, end: Date, ranges: readonly { s: Date; e: Date }[]): boolean =>
  ranges.some((r) => start < r.e && r.s < end);

/** The slots of one IST date (taken / too-soon / time-off slots stay listed as unavailable). */
export const daySlots = (ctx: SlotContext, date: string): Slot[] => {
  if (ctx.holidays.has(date)) return [];
  const weekday = isoWeekday(date);
  const earliest = ctx.now.getTime() + ctx.minLeadMinutes * 60_000;
  const lastDay = addDays(istDateOf(ctx.now), ctx.horizonDays - 1);
  const blocked = [
    ...ctx.timeOff.map((t) => ({ s: t.startsAt, e: t.endsAt })),
    ...(ctx.busy ?? []).map((b) => ({ s: b.start, e: b.end })),
  ];
  const out = new Map<string, Slot>();
  for (const rule of ctx.rules) {
    if (rule.weekday !== weekday) continue;
    if (rule.validFrom !== null && date < rule.validFrom) continue;
    if (rule.validTo !== null && date > rule.validTo) continue;
    const modes = rule.modes.filter((m) => ctx.vetModes.includes(m));
    if (modes.length === 0 || (ctx.mode !== undefined && !modes.includes(ctx.mode))) continue;
    for (let m = rule.startMinute; m + rule.slotMinutes <= rule.endMinute; m += rule.slotMinutes) {
      const start = istToUtc(date, m);
      const end = new Date(start.getTime() + rule.slotMinutes * 60_000);
      const key = start.toISOString();
      if (out.has(key)) continue;
      out.set(key, {
        start: key,
        end: end.toISOString(),
        time: toHhmm(m),
        modes,
        available: start.getTime() >= earliest && date <= lastDay && !overlaps(start, end, blocked),
      });
    }
  }
  return [...out.values()].sort((a, b) => (a.start < b.start ? -1 : 1));
};

/** `days` consecutive IST dates from `from` (the date strip + time chips). */
export const slotDays = (ctx: SlotContext, from: string, days: number) =>
  Array.from({ length: days }, (_, i) => {
    const date = addDays(from, i);
    return {
      date,
      weekday: WEEKDAYS[new Date(`${date}T00:00:00.000Z`).getUTCDay()] ?? 'Sun',
      slots: daySlots(ctx, date),
    };
  });

/** The first bookable slot within the horizon (card "Next Slot"), or null. */
export const nextSlot = (ctx: SlotContext): Slot | null => {
  const today = istDateOf(ctx.now);
  for (let i = 0; i < ctx.horizonDays; i += 1) {
    const free = daySlots(ctx, addDays(today, i)).find((s) => s.available);
    if (free !== undefined) return free;
  }
  return null;
};

/**
 * Do these weekly rules still offer [start, end) in `mode` (IST)? A rule edit that leaves a
 * future booking uncovered → 409 BOOKINGS_AFFECTED (D-63 #22); an uncovered HOLD just expires.
 */
export const ruleCovers = (
  rules: readonly Rule[],
  vetModes: readonly ConsultMode[],
  booking: { start: Date; end: Date; mode: ConsultMode },
): boolean => {
  if (!vetModes.includes(booking.mode)) return false;
  const date = istDateOf(booking.start);
  const weekday = isoWeekday(date);
  const startMinute = Math.round((booking.start.getTime() - istToUtc(date, 0).getTime()) / 60_000);
  const endMinute =
    startMinute + Math.round((booking.end.getTime() - booking.start.getTime()) / 60_000);
  return rules.some(
    (r) =>
      r.weekday === weekday &&
      (r.validFrom === null || date >= r.validFrom) &&
      (r.validTo === null || date <= r.validTo) &&
      r.modes.includes(booking.mode) &&
      startMinute >= r.startMinute &&
      endMinute <= r.endMinute,
  );
};
