import { addDays, daysBetween } from '../../middleware/http.js';

/** Card status of a withdrawal course (computed, never stored). */
export const WITHDRAWAL_STATUSES = [
  'IN_WITHDRAWAL',
  'ENDS_TOMORROW',
  'SAFE',
  'CLEARANCE_LOGGED',
] as const;
export type WithdrawalStatus = (typeof WITHDRAWAL_STATUSES)[number];

export interface CourseFacts {
  plannedStart: string;
  startedOn: string | null;
  durationDays: number;
  eggDays: number;
  meatDays: number;
  /** Logged dose days (`YYYY-MM-DD`). */
  doseDates: readonly string[];
  cleared: boolean;
}

const later = (a: string, b: string) => (a > b ? a : b);

/**
 * Safe dates of one course (IST dates; safe = last dose + withdrawal days). With no logged dose the
 * last dose is the planned one; once doses are logged, the last dose = last logged day + the doses
 * still owed, so a late or missed dose moves the safe dates.
 */
export const courseState = (c: CourseFacts, today: string) => {
  const start = c.startedOn ?? c.plannedStart;
  const logged = [...c.doseDates].sort();
  const last = logged.at(-1);
  const owed = Math.max(0, c.durationDays - logged.length);
  const plannedLastDose = addDays(start, c.durationDays - 1);
  const lastDoseOn = last === undefined ? plannedLastDose : addDays(last, owed);
  const eggSafeOn = addDays(lastDoseOn, c.eggDays);
  const meatSafeOn = addDays(lastDoseOn, c.meatDays);
  const allSafe = later(eggSafeOn, meatSafeOn);
  const status: WithdrawalStatus = c.cleared
    ? 'CLEARANCE_LOGGED'
    : today >= allSafe
      ? 'SAFE'
      : addDays(today, 1) === allSafe
        ? 'ENDS_TOMORROW'
        : 'IN_WITHDRAWAL';
  const n = last === undefined ? daysBetween(start, today) + 1 : logged.length;
  return {
    status,
    courseDay: { n: Math.min(c.durationDays, Math.max(0, n)), of: c.durationDays },
    plannedLastDose,
    lastDoseOn,
    lastLoggedDose: last ?? null,
    dosesLogged: logged.length,
    eggSafeOn,
    eggDaysRemaining: Math.max(0, daysBetween(today, eggSafeOn)),
    meatSafeOn,
    meatDaysRemaining: Math.max(0, daysBetween(today, meatSafeOn)),
    allSafeOn: allSafe,
  };
};
