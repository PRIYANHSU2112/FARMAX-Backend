/**
 * Ids of every uploaded file that any column of this database links to (read only). Input of the
 * media-service sweep: `pnpm --filter @farmx/database run media:refs -- --out refs.json`
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { createLogger } from '@farmx/common/logger';

import { closeDatabase, getDatabase } from '../src/client.js';

const { values } = parseArgs({ options: { out: { type: 'string' } } });
const url = process.env.DATABASE_URL;
if (url === undefined || values.out === undefined) {
  process.stderr.write('Usage: DATABASE_URL=… media:refs -- --out refs.json\n');
  process.exit(1);
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const FILE = `(${UUID})(?:-t[0-9]*)?[.](?:webp|mp4|pdf)`;
const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;

const db = getDatabase({
  url,
  logger: createLogger({ service: 'media-refs', level: 'error' }),
  slowQueryMs: 60_000,
});
const columns = await db.$queryRawUnsafe<{ table: string; column: string; type: string }[]>(`
  SELECT c.relname::text AS "table", a.attname::text AS "column", t.typname::text AS "type"
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid AND c.relkind IN ('r', 'p') AND NOT c.relispartition
  JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  JOIN pg_type t ON t.oid = a.atttypid
  WHERE a.attnum > 0 AND NOT a.attisdropped
    AND (t.typname IN ('text', 'varchar', 'bpchar', 'json', 'jsonb', '_text', '_varchar')
         OR (t.typname = 'uuid' AND a.attname ~* 'mediaid$'))
  ORDER BY 1, 2`);

const ids = new Set<string>();
for (const { table, column, type } of columns) {
  const col = ident(column);
  const rows = await db.$queryRawUnsafe<{ id: string }[]>(
    type === 'uuid'
      ? `SELECT DISTINCT ${col}::text AS id FROM ${ident(table)} WHERE ${col} IS NOT NULL`
      : `SELECT DISTINCT m[1] AS id FROM ${ident(table)}, regexp_matches(${col}::text, '${FILE}', 'g') AS m
         WHERE ${col}::text ~ '${FILE}'`,
  );
  for (const r of rows) ids.add(r.id);
}
const { hostname, pathname } = new URL(url);
writeFileSync(
  values.out,
  JSON.stringify(
    { database: `${hostname}${pathname}`, createdAt: new Date().toISOString(), ids: [...ids] },
    null,
    1,
  ),
);
process.stdout.write(`${ids.size} files referenced in ${columns.length} columns → ${values.out}\n`);
await closeDatabase();
