/**
 * Deletes public uploads that no database column links to. DRY RUN unless `--apply` is given.
 *
 *   1. For EVERY database that uses this bucket folder (the folder may be shared!):
 *        DATABASE_URL=… pnpm --filter @farmx/database run media:refs -- --out refs-prod.json
 *   2. pnpm --filter @farmx/media-service run media:sweep -- --refs refs-prod.json,refs-dev.json
 *   3. Read the report, then repeat step 2 with `--apply`.
 *
 * Options: --min-age-days 30 (at least 7).
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';

import { SpacesStorage } from '../src/adapters/spaces.js';
import { loadConfig } from '../src/config/index.js';
import {
  planSweep,
  type RefsFile,
  type StoredObject,
  sweepProblems,
} from '../src/features/media/sweep.js';

const { values } = parseArgs({
  options: {
    refs: { type: 'string', default: '' },
    apply: { type: 'boolean', default: false },
    'min-age-days': { type: 'string', default: '30' },
  },
});
const say = (line: string) => process.stdout.write(`${line}\n`);

const config = loadConfig();
const minAgeDays = Math.max(7, Number(values['min-age-days']) || 30);
const refs = values.refs
  .split(',')
  .filter(Boolean)
  .map((f) => JSON.parse(readFileSync(f, 'utf8')) as RefsFile);

const client = new S3Client({
  endpoint: config.AWS_ENDPOINT,
  region: config.AWS_REGION,
  credentials: {
    accessKeyId: config.AWS_ACCESS_KEY_ID,
    secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
  },
});
const objects: StoredObject[] = [];
let token: string | undefined;
do {
  const page = await client.send(
    new ListObjectsV2Command({
      Bucket: config.AWS_BUCKET_NAME,
      Prefix: `${config.BUCKET_FOLDER_PATH}/`,
      // Private files live in sub-folders and have their own clean-up.
      Delimiter: '/',
      ...(token === undefined ? {} : { ContinuationToken: token }),
    }),
  );
  for (const o of page.Contents ?? [])
    if (o.Key !== undefined && o.LastModified !== undefined)
      objects.push({ key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified });
  token = page.NextContinuationToken;
} while (token !== undefined);

const now = new Date();
const plan = planSweep(objects, {
  folder: config.BUCKET_FOLDER_PATH,
  referencedIds: new Set(refs.flatMap((r) => r.ids)),
  now,
  minAgeDays,
});
const bytes = plan.remove.reduce((sum, o) => sum + o.size, 0);
say(`bucket ${config.AWS_BUCKET_NAME}/${config.BUCKET_FOLDER_PATH}: ${objects.length} files`);
say(`databases: ${refs.map((r) => r.database).join(', ') || 'none'}`);
say(
  `kept: ${plan.kept.referenced} in use, ${plan.kept.young} younger than ${minAgeDays} days, ${plan.kept.notMedia} not ours`,
);
say(`to delete: ${plan.remove.length} files, ${(bytes / 1_048_576).toFixed(1)} MB`);
for (const o of plan.remove.slice(0, 50)) say(`  ${o.key}  ${o.lastModified.toISOString()}`);
if (plan.remove.length > 50) say(`  … and ${plan.remove.length - 50} more`);

const problems = sweepProblems(refs, plan, objects.length, now);
for (const p of problems) say(`STOP: ${p}`);
if (!values.apply) say('Dry run: nothing was deleted.');
else if (problems.length > 0) {
  say('Nothing was deleted.');
  process.exitCode = 1;
} else {
  const storage = new SpacesStorage(config, client);
  await storage.deleteObjects(plan.remove.map((o) => o.key));
  say(`Deleted ${plan.remove.length} files.`);
}
client.destroy();
