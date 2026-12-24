import Joi from 'joi';

/**
 * Change feeds between services (D-84: accounting-service reads the money records of their owners).
 * Rows come in (`updatedAt`, `id`) order; the reader keeps the cursor of the last row it saw and may
 * read the same row again, so its work must be idempotent.
 */
export interface FeedQuery {
  after?: string;
  limit: number;
}

export interface FeedPosition {
  at: Date;
  id: string;
}

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const CURSOR = new RegExp(`^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z)_(${UUID})$`);
const START: FeedPosition = { at: new Date(0), id: '00000000-0000-0000-0000-000000000000' };

/** `?after=<ISO time>_<uuid>&limit=` */
export const feedQuery = Joi.object({
  after: Joi.string().pattern(CURSOR),
  limit: Joi.number().integer().min(1).max(500).default(200),
});

export const feedCursor = (p: FeedPosition): string => `${p.at.toISOString()}_${p.id}`;

/** Where a feed goes on from (no cursor = from the first row). */
export const feedPosition = (after: string | undefined): FeedPosition => {
  const m = after === undefined ? null : CURSOR.exec(after);
  return m?.[1] === undefined || m[2] === undefined ? START : { at: new Date(m[1]), id: m[2] };
};

/** Prisma `where` + `orderBy` of a feed on (`updatedAt`, `id`). */
export const feedWhere = ({ at, id }: FeedPosition) => ({
  OR: [{ updatedAt: { gt: at } }, { updatedAt: at, id: { gt: id } }],
  // The planner can use the (updatedAt, id) index only with a plain range next to the OR.
  updatedAt: { gte: at },
});
export const FEED_ORDER = [{ updatedAt: 'asc' as const }, { id: 'asc' as const }];

export interface FeedRow {
  updatedAt: Date;
  id: string;
}

/** Rows as JSON: BigInt paise as numbers (2^53 paise is ₹90 lakh crore). */
export const feedJson = (rows: readonly object[]): unknown[] =>
  JSON.parse(
    JSON.stringify(rows, (_, v: unknown) => (typeof v === 'bigint' ? Number(v) : v)),
  ) as unknown[];

export const feedPage = (rows: readonly FeedRow[]) => {
  const last = rows.at(-1);
  return {
    items: feedJson(rows),
    nextCursor: last === undefined ? null : feedCursor({ at: last.updatedAt, id: last.id }),
  };
};
