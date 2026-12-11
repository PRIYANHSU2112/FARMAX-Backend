/** India time helpers. Business days are IST calendar days (`YYYY-MM-DD`). */
const IST_MS = 330 * 60_000;

/** The IST calendar day of an instant. */
export const istDay = (at: Date = new Date()): string =>
  new Date(at.getTime() + IST_MS).toISOString().slice(0, 10);

/** `YYYY-MM-DD` → the value of a Postgres `date` column (UTC midnight, as Prisma maps it). */
export const toDateColumn = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

/** A Postgres `date` column → `YYYY-MM-DD`. */
export const fromDateColumn = (date: Date): string => date.toISOString().slice(0, 10);

/** The instant of `HH:mm` IST on an IST day. */
export const istAt = (day: string, hhmm: string): Date => new Date(`${day}T${hhmm}:00+05:30`);

/** Paise (BigInt) → rupees number for responses (2 decimals). */
export const rupees = (paise: bigint | null | undefined): number | null =>
  paise === null || paise === undefined ? null : Number(paise) / 100;
