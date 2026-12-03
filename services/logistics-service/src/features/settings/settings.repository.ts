import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

type SettingRow = Prisma.LgxSettingGetPayload<object>;

/** `logistics_settings` (versioned key / value). */
export class SettingsRepository {
  constructor(private readonly deps: { db: Database }) {}

  find(key: string, tx?: Tx): Promise<SettingRow | null> {
    return (tx ?? this.deps.db).lgxSetting.findUnique({ where: { key } });
  }

  all(): Promise<SettingRow[]> {
    return this.deps.db.lgxSetting.findMany({ orderBy: { key: 'asc' } });
  }

  /** First write of a key (version 0 → 1). A concurrent first write fails on the primary key. */
  async create(tx: Tx, key: string, value: object, userId: string): Promise<void> {
    await tx.lgxSetting.create({
      data: { key, value, version: 1, updatedByUserId: userId },
    });
  }

  /** Optimistic update: 0 rows = someone changed it first. */
  async update(
    tx: Tx,
    key: string,
    expectedVersion: number,
    value: object,
    userId: string,
  ): Promise<boolean> {
    const { count } = await tx.lgxSetting.updateMany({
      where: { key, version: expectedVersion },
      data: {
        value,
        version: { increment: 1 },
        updatedByUserId: userId,
      },
    });
    return count === 1;
  }
}
