/** Accounting days are India (IST) calendar days, `YYYY-MM-DD`; months are `YYYY-MM`. */
const IST_MS = 330 * 60_000;

export const istDay = (at: Date = new Date()): string =>
  new Date(at.getTime() + IST_MS).toISOString().slice(0, 10);

/** `YYYY-MM-DD` → the value of a Postgres `date` column (UTC midnight, as Prisma maps it). */
export const toDateColumn = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
export const fromDateColumn = (date: Date): string => date.toISOString().slice(0, 10);

export const monthOf = (day: string): string => day.slice(0, 7);

/** `2026-12` → `2026-12-31`. */
export const lastDayOf = (month: string): string =>
  fromDateColumn(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)));

/** `2026-12` → `2027-01-01`. */
export const firstOfNext = (month: string): string =>
  fromDateColumn(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1)));

/** The day an entry can carry: its own, else the first one after the locked months and the start of the books. */
export const openDay = (
  day: string,
  lockedThrough: string | null,
  startsOn: string | null,
): string => {
  const from = startsOn !== null && day < startsOn ? startsOn : day;
  return lockedThrough !== null && monthOf(from) <= lockedThrough
    ? firstOfNext(lockedThrough)
    : from;
};

/** First day of the Indian financial year (1 April) a day falls in. */
export const fyStart = (day: string): string => {
  const year = Number(day.slice(0, 4));
  return `${String(Number(day.slice(5, 7)) >= 4 ? year : year - 1)}-04-01`;
};

/** `2026-12-23` → `2627`. */
export const fyLabel = (day: string): string => {
  const start = Number(fyStart(day).slice(0, 4));
  return `${String(start % 100).padStart(2, '0')}${String((start + 1) % 100).padStart(2, '0')}`;
};
