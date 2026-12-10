import Joi from 'joi';

/** Longest range of a stats / report query, so it always stays an index range scan. */
export const MAX_STATS_DAYS = 92;
const DAY_MS = 86_400_000;

/** India business days, both inclusive. */
export interface StatsRange {
  /** `YYYY-MM-DD` (IST). */
  from: string;
  /** `YYYY-MM-DD` (IST). */
  to: string;
}

const istDay = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .custom((value: string, helpers) => {
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value
      ? helpers.error('string.pattern.base')
      : value;
  })
  .required()
  .messages({ 'string.pattern.base': '{{#label}} must be a date, YYYY-MM-DD' });

/**
 * Query of a stats API on a growing table: `from` and `to` are REQUIRED (an open range would scan
 * the whole table), `to` ≥ `from`, at most {@link MAX_STATS_DAYS} days apart.
 */
export const statsQuery = (extra: Record<string, Joi.Schema> = {}): Joi.ObjectSchema =>
  Joi.object({
    from: istDay.description('First day, YYYY-MM-DD (India time)'),
    to: istDay.description(
      `Last day (inclusive), YYYY-MM-DD (India time); at most ${String(MAX_STATS_DAYS)} days after \`from\``,
    ),
    ...extra,
  })
    .custom((value: StatsRange, helpers) => {
      const days = (Date.parse(value.to) - Date.parse(value.from)) / DAY_MS;
      if (days < 0) return helpers.error('stats.order');
      if (days > MAX_STATS_DAYS) return helpers.error('stats.wide');
      return value;
    })
    .messages({
      'stats.order': '"to" must not be before "from"',
      'stats.wide': `The range may be at most ${String(MAX_STATS_DAYS)} days`,
    });

const IST_MS = 5.5 * 3_600_000;

/** The India day of an instant, `YYYY-MM-DD` (default: now). */
export const istToday = (now = Date.now()): string =>
  new Date(now + IST_MS).toISOString().slice(0, 10);

/** Midnight India time of the day holding `now` (a server in UTC must not use setHours). */
export const istDayStart = (now = Date.now()): Date =>
  new Date(`${istToday(now)}T00:00:00.000+05:30`);

/** The range of the same length just before `range` ("vs previous period"). */
export const previousRange = ({ from, to }: StatsRange): StatsRange => {
  const days = Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;
  const end = Date.parse(from) - DAY_MS;
  return {
    from: new Date(end - (days - 1) * DAY_MS).toISOString().slice(0, 10),
    to: new Date(end).toISOString().slice(0, 10),
  };
};

/** IST days → half-open instants for a database filter: `gte` ≤ t < `lt`. */
export const istRange = ({ from, to }: StatsRange): { gte: Date; lt: Date } => ({
  gte: new Date(`${from}T00:00:00.000+05:30`),
  lt: new Date(Date.parse(`${to}T00:00:00.000+05:30`) + DAY_MS),
});

/** `[{ status: 'A', count: 2 }]` → `{ A: 2 }`. */
export const toCounts = <K extends string>(
  rows: readonly { key: K | null; count: number }[],
): Partial<Record<K, number>> => {
  const out: Partial<Record<K, number>> = {};
  for (const { key, count } of rows) if (key !== null) out[key] = (out[key] ?? 0) + count;
  return out;
};

export const sumCounts = (rows: readonly { count: number }[]): number =>
  rows.reduce((total, r) => total + r.count, 0);

/** Swagger schema of `map<name, number>`. */
export const countsSchema = (description: string): Joi.Schema =>
  Joi.object().pattern(Joi.string(), Joi.number().integer()).description(description);
