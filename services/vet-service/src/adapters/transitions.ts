/**
 * State machines (D-63 rev 3/4). Each stateful entity has ONE code table (`<feature>.transitions.ts`).
 * - The services change a status only with a conditional update
 *   `UPDATE … SET status = $to WHERE id = $1 AND status = ANY($allowedFrom)` → 0 rows = 409.
 * - The same table is generated into `vet_state_transitions` by the migration
 *   (`pnpm --filter @farmx/vet-service transitions:sql`), and a BEFORE UPDATE trigger checks every
 *   status change against it, so raw SQL cannot skip a step either.
 * - A test asserts the DB rows equal the code tables, both ways.
 */
export interface Edge<S extends string> {
  from: S;
  to: S;
  /** System-only edge (late capture, timeouts, …): no API may request it. */
  systemOnly?: string;
}

export interface TransitionTable<S extends string = string> {
  /** Name used by the trigger (`vet_guard_transition('<entity>')`). */
  entity: string;
  edges: readonly Edge<S>[];
}

export const defineTransitions = <S extends string>(
  entity: string,
  edges: readonly Edge<S>[],
): TransitionTable<S> => ({ entity, edges });

/**
 * The statuses that may move to `to`. API callers never get system-only edges; a system path
 * passes its marker (e.g. `LATE_CAPTURE`) and gets exactly those edges as well.
 */
export const allowedFrom = <S extends string>(
  table: TransitionTable<S>,
  to: S,
  system?: string,
): S[] =>
  table.edges
    .filter((e) => e.to === to && (e.systemOnly === undefined || e.systemOnly === system))
    .map((e) => e.from);

export const canMove = <S extends string>(
  table: TransitionTable<S>,
  from: S,
  to: S,
  system?: string,
): boolean => allowedFrom(table, to, system).includes(from);

const sqlText = (value: string | undefined): string =>
  value === undefined ? 'NULL' : `'${value.replaceAll("'", "''")}'`;

/** `INSERT … VALUES` rows of the given tables (migration seed). */
export const transitionsSql = (tables: readonly TransitionTable[]): string => {
  const rows = tables.flatMap((t) =>
    t.edges.map(
      (e) =>
        `  (${sqlText(t.entity)}, ${sqlText(e.from)}, ${sqlText(e.to)}, ${sqlText(e.systemOnly)})`,
    ),
  );
  return [
    `INSERT INTO "vet_state_transitions" ("entity", "fromStatus", "toStatus", "systemOnly") VALUES`,
    `${rows.join(',\n')};`,
  ].join('\n');
};
