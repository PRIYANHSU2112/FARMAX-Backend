import { ConflictError, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import { type Tx, toPage } from '@farmx/database';

import type { Caller } from '../middleware/guards.js';

/** Who did it, from where. */
export interface ActorRef {
  userId: string;
  ip: string | null;
  requestId: string | null;
}

/** A row as JSON: BigInt → number (2^53 paise is ₹90 lakh crore). */
export type Plain<T> = {
  [K in keyof T]: T[K] extends bigint ? number : T[K] extends bigint | null ? number | null : T[K];
};

export const plain = <T extends object>(row: T): Plain<T> =>
  Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v]),
  ) as Plain<T>;

export const omit = <T extends object, K extends keyof T>(
  row: T,
  ...keys: readonly K[]
): Omit<T, K> => {
  const drop = new Set<PropertyKey>(keys);
  return Object.fromEntries(Object.entries(row).filter(([k]) => !drop.has(k))) as Omit<T, K>;
};

export const pageOf = <T extends { id: string }>(rows: readonly T[], limit: number) => {
  const p = toPage(rows, limit);
  return { ...p, items: p.items.map(plain) };
};

export const actorOf = (c: Caller): ActorRef => ({
  userId: c.userId,
  ip: c.ip,
  requestId: c.requestId,
});

export const conflict = (reason: string, message: string, extra: object = {}): ConflictError =>
  new ConflictError(message, { details: { reason, ...extra } });

export const samePerson = (message: string): ForbiddenError =>
  new ForbiddenError(message, { details: { reason: 'SAME_PERSON' } });

/** The locked row at the version the caller read, else 404 / 409 VERSION_CONFLICT. */
export const atVersion = <T extends { version: number }>(
  row: T | null,
  expected: number,
  what: string,
): T => {
  if (row === null) throw new NotFoundError(what);
  if (row.version !== expected)
    throw conflict('VERSION_CONFLICT', 'Changed by someone else; reload and try again', {
      currentVersion: row.version,
    });
  return row;
};

export const inStatus = <T extends { status: string }>(row: T, allowed: readonly string[]): T => {
  if (!allowed.includes(row.status))
    throw conflict('BAD_STATUS', `Not allowed while ${row.status}`, { status: row.status });
  return row;
};

export const found = <T>(row: T | null, what: string): T => {
  if (row === null) throw new NotFoundError(what);
  return row;
};

/** Takes `count` continuous numbers of a kind in a financial year and returns the first. */
export const takeNumbers = async (tx: Tx, kind: string, fy: string, count = 1): Promise<number> => {
  const [r] = await tx.$queryRaw<{ first: number }[]>`
    INSERT INTO "acc_sequences" ("kind", "fy", "next") VALUES (${kind}, ${fy}, ${count + 1})
    ON CONFLICT ("kind", "fy") DO UPDATE SET "next" = "acc_sequences"."next" + ${count}
    RETURNING ("next" - ${count})::int AS "first"`;
  return r?.first ?? 1;
};
