/** One object of the bucket. */
export interface StoredObject {
  key: string;
  size: number;
  lastModified: Date;
}

export interface SweepPlan {
  remove: StoredObject[];
  /** Why the rest stays. */
  kept: { referenced: number; young: number; notMedia: number };
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const PUBLIC_FILE = new RegExp(`^(${UUID})(?:-t|-t\\d+)?\\.(?:webp|mp4|pdf)$`);

/**
 * Public uploads nobody links to any more (replaced pictures, uploads of a form that was never
 * saved). Only files this service made, directly in the folder: private sub-folders, other projects
 * and unknown names are never touched. Image and thumbnail share one id, so they stay or go together.
 */
export function planSweep(
  objects: readonly StoredObject[],
  options: { folder: string; referencedIds: ReadonlySet<string>; now: Date; minAgeDays: number },
): SweepPlan {
  const plan: SweepPlan = { remove: [], kept: { referenced: 0, young: 0, notMedia: 0 } };
  const limit = options.now.getTime() - options.minAgeDays * 86_400_000;
  for (const object of objects) {
    const name = object.key.startsWith(`${options.folder}/`)
      ? object.key.slice(options.folder.length + 1)
      : '';
    const id = PUBLIC_FILE.exec(name)?.[1];
    if (id === undefined) plan.kept.notMedia += 1;
    else if (options.referencedIds.has(id)) plan.kept.referenced += 1;
    else if (object.lastModified.getTime() > limit) plan.kept.young += 1;
    else plan.remove.push(object);
  }
  return plan;
}

/** Result of `media:refs` for one database. */
export interface RefsFile {
  database: string;
  createdAt: string;
  ids: string[];
}

/** Reasons not to delete anything; empty = safe to apply. */
export function sweepProblems(
  refs: readonly RefsFile[],
  plan: SweepPlan,
  total: number,
  now: Date,
): string[] {
  const problems: string[] = [];
  if (refs.length === 0)
    problems.push('No reference file: run media:refs for EVERY database first');
  for (const r of refs) {
    if (now.getTime() - Date.parse(r.createdAt) > 24 * 3_600_000)
      problems.push(`References of ${r.database} are older than 24 hours`);
    if (r.ids.length === 0) problems.push(`${r.database} references no file at all`);
  }
  if (total > 0 && plan.remove.length > total / 2)
    problems.push(
      `More than half of all files (${String(plan.remove.length)} of ${String(total)}) would go: is a database missing?`,
    );
  return problems;
}
