import type { RunInTransaction, Tx } from '@farmx/database';

const pending = new WeakMap<Tx, (() => void)[]>();

/**
 * Runs `fn` once the transaction that owns `tx` has COMMITTED (never after a rollback), e.g. to
 * enqueue a job that must see the committed rows. `fn` must not throw (fire-and-forget work).
 * Only transactions opened through the container's `runInTransaction` (which the inbox consumer
 * uses too) fire their callbacks; anything else is recovered by the alerts-sweep.
 */
export const afterCommit = (tx: Tx, fn: () => void): void => {
  const list = pending.get(tx);
  if (list === undefined) pending.set(tx, [fn]);
  else list.push(fn);
};

/** Wraps the shared runner so `afterCommit` callbacks fire after the commit. */
export const withAfterCommit =
  (run: RunInTransaction): RunInTransaction =>
  async (work) => {
    let owner: Tx | undefined;
    const result = await run((tx) => {
      owner = tx;
      return work(tx);
    });
    const list = owner === undefined ? undefined : pending.get(owner);
    if (owner !== undefined && list !== undefined) {
      pending.delete(owner);
      for (const fn of list)
        try {
          fn();
        } catch {
          // fire-and-forget: a failed callback never fails the committed work.
        }
    }
    return result;
  };
