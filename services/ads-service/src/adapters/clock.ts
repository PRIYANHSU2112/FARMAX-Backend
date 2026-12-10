/** India time helpers. Business days are IST calendar days (`YYYY-MM-DD`). */
const IST_MS = 330 * 60_000;

/** The IST calendar day of an instant. */
export const istDay = (at: Date = new Date()): string =>
  new Date(at.getTime() + IST_MS).toISOString().slice(0, 10);

/** `YYYY-MM-DD` → the value of a Postgres `date` column (UTC midnight, as Prisma maps it). */
export const toDateColumn = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

/** A Postgres `date` column → `YYYY-MM-DD`. */
export const fromDateColumn = (date: Date): string => date.toISOString().slice(0, 10);

/** `YYYY-MM-DD` plus n calendar days. */
export const addDays = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
