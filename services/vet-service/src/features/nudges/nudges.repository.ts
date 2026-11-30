import type { Database } from '@farmx/database/client';

/** `vet_nudge_dismissals`: "Not now" on a reminder pop-up (for good, or until a time). */
export class NudgesRepository {
  constructor(private readonly deps: { db: Database }) {}

  /** Keys hidden for this user right now. */
  async hidden(userId: string, keys: readonly string[], now: Date): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    const rows = await this.deps.db.nudgeDismissal.findMany({
      where: { userId, nudgeKey: { in: [...keys] }, OR: [{ until: null }, { until: { gt: now } }] },
      select: { nudgeKey: true },
    });
    return new Set(rows.map((r) => r.nudgeKey));
  }

  /** Idempotent per (user, key): the latest choice wins. */
  async upsert(userId: string, nudgeKey: string, until: Date | null): Promise<void> {
    await this.deps.db.nudgeDismissal.upsert({
      where: { userId_nudgeKey: { userId, nudgeKey } },
      create: { userId, nudgeKey, until },
      update: { until },
    });
  }
}
