import type { Database } from '@farmx/database/client';

import type { QuickReply } from './vetapp.types.js';

/** `vet_quick_replies` (D-81): one row per vet, If-Match on `version` (a new row starts at 1). */
export class VetappRepository {
  constructor(private readonly deps: { db: Database }) {}

  async quickReplies(vetId: string) {
    return await this.deps.db.vetQuickReplies.findUnique({ where: { vetId } });
  }

  /** The new version, or null when `version` is stale (0 = "no saved list yet"). */
  async saveQuickReplies(
    vetId: string,
    version: number,
    items: QuickReply[],
  ): Promise<number | null> {
    const json = items.map((i) => ({ id: i.id, en: i.en, hi: i.hi }));
    if (version === 0) {
      const created = await this.deps.db.vetQuickReplies.createMany({
        data: [{ vetId, items: json, version: 1 }],
        skipDuplicates: true,
      });
      if (created.count === 1) return 1;
    }
    const r = await this.deps.db.vetQuickReplies.updateMany({
      where: { vetId, version },
      data: { items: json, version: { increment: 1 } },
    });
    return r.count === 1 ? version + 1 : null;
  }
}
