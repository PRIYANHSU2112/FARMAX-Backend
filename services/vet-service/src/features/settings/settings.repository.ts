import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

/** `vet_settings` (one row per overridden key). */
export class SettingsRepository {
  constructor(private readonly deps: { db: Database }) {}

  all() {
    return this.deps.db.vetSetting.findMany({ orderBy: { key: 'asc' } });
  }

  get(tx: Tx, key: string) {
    return tx.vetSetting.findUnique({ where: { key } });
  }

  async create(tx: Tx, key: string, value: Prisma.InputJsonValue, updatedBy: string) {
    // Version 1: "0" means "still the code default", so a stale If-Match 0 cannot match again.
    await tx.vetSetting.create({ data: { key, value, updatedBy, version: 1 } });
  }

  async update(
    tx: Tx,
    key: string,
    version: number,
    value: Prisma.InputJsonValue,
    updatedBy: string,
  ): Promise<boolean> {
    const n = await tx.vetSetting.updateMany({
      where: { key, version },
      data: { value, updatedBy, version: { increment: 1 } },
    });
    return n.count === 1;
  }
}
