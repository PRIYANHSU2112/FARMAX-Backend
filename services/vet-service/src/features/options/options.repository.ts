import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import type { OptionKind } from './options.types.js';

/** `vet_options`. */
export class OptionsRepository {
  constructor(private readonly deps: { db: Database }) {}

  list(kind?: OptionKind) {
    return this.deps.db.vetOption.findMany({
      where: kind === undefined ? {} : { kind },
      orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }, { label: 'asc' }],
    });
  }

  byId(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).vetOption.findUnique({ where: { id } });
  }

  create(tx: Tx, data: Prisma.VetOptionUncheckedCreateInput) {
    return tx.vetOption.create({ data });
  }

  async update(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.VetOptionUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const n = await tx.vetOption.updateMany({
      where: { id, version },
      data: { ...data, version: { increment: 1 } },
    });
    return n.count === 1;
  }
}
