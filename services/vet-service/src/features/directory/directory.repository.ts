import type { Database } from '@farmx/database/client';

/** `vet_favorites` (the heart on Vet Details). */
export class DirectoryRepository {
  constructor(private readonly deps: { db: Database }) {}

  /** Idempotent: a second add is a no-op. */
  async addFavorite(userId: string, vetId: string): Promise<void> {
    await this.deps.db.vetFavorite.createMany({ data: [{ userId, vetId }], skipDuplicates: true });
  }

  async removeFavorite(userId: string, vetId: string): Promise<void> {
    await this.deps.db.vetFavorite.deleteMany({ where: { userId, vetId } });
  }

  async isFavorite(userId: string, vetId: string): Promise<boolean> {
    return (await this.deps.db.vetFavorite.count({ where: { userId, vetId } })) > 0;
  }

  async favoriteVetIds(userId: string): Promise<{ vetId: string }[]> {
    return this.deps.db.vetFavorite.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { vetId: true },
      take: 100,
    });
  }
}
