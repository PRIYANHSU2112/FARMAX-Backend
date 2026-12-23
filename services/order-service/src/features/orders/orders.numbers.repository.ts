import type { Tx } from '@farmx/database';
import { Prisma } from '@farmx/database/client';

/** Where the numbers of each yearly series are stored: `[table, column]`. */
const STORED = {
  ORD: ['orders', 'orderNo'],
  RET: ['order_returns', 'returnNo'],
  CNR: ['order_credit_note_requests', 'requestNo'],
} as const;
export type YearlySeries = keyof typeof STORED;

const format = (kind: YearlySeries, yy: string, n: number) =>
  `${kind}-${yy}-${String(n).padStart(7, '0')}`;

/**
 * Next KIND-yy-nnnnnnn that no row has yet, from the atomic yearly counter (committed with the
 * row). Rows written without the counter (imports, demo data) leave it behind; it then jumps past
 * the highest stored number. Safe under concurrency: the upsert keeps the counter row locked until
 * the transaction ends.
 */
export const nextYearlyNo = async (
  tx: Tx,
  kind: YearlySeries,
  now = new Date(),
): Promise<string> => {
  const year = now.getUTCFullYear() % 100;
  const yy = String(year).padStart(2, '0');
  const [first] = await tx.$queryRaw<{ last: number }[]>`
    INSERT INTO "order_sequences" ("kind", "year", "last") VALUES (${kind}, ${year}, 1)
    ON CONFLICT ("kind", "year") DO UPDATE SET "last" = "order_sequences"."last" + 1
    RETURNING "last"`;
  const no = format(kind, yy, first?.last ?? 1);
  const table = Prisma.raw(`"${STORED[kind][0]}"`);
  const column = Prisma.raw(`"${STORED[kind][1]}"`);
  const taken = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM ${table} WHERE ${column} = ${no} LIMIT 1`;
  if (taken.length === 0) return no;
  const [jumped] = await tx.$queryRaw<{ last: number }[]>`
    UPDATE "order_sequences" SET "last" = GREATEST("last", (
      SELECT COALESCE(MAX(substring(${column} FROM '^[A-Z]+-[0-9]+-([0-9]{1,9})$')::int), 0)
      FROM ${table} WHERE starts_with(${column}, ${`${kind}-${yy}-`})
    )) + 1
    WHERE "kind" = ${kind} AND "year" = ${year}
    RETURNING "last"`;
  if (jumped === undefined) throw new Error(`no counter row for ${kind} ${yy}`);
  return format(kind, yy, jumped.last);
};
