import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

export type TemplateRow = Prisma.LgxChecklistTemplateGetPayload<object>;

/** `logistics_checklist_templates`. */
export class ChecklistsRepository {
  constructor(private readonly deps: { db: Database }) {}

  list(status?: string): Promise<TemplateRow[]> {
    return this.deps.db.lgxChecklistTemplate.findMany({
      where: status === undefined ? {} : { status },
      orderBy: [{ appliesTo: 'asc' }, { updatedAt: 'desc' }],
      take: 100,
    });
  }

  /** The newest ACTIVE template of each kind. */
  active(): Promise<TemplateRow[]> {
    return this.deps.db.lgxChecklistTemplate.findMany({
      where: { status: 'ACTIVE' },
      orderBy: { updatedAt: 'desc' },
      distinct: ['appliesTo'],
    });
  }

  find(id: string, tx?: Tx): Promise<TemplateRow | null> {
    return (tx ?? this.deps.db).lgxChecklistTemplate.findUnique({ where: { id } });
  }

  create(tx: Tx, data: Prisma.LgxChecklistTemplateUncheckedCreateInput): Promise<TemplateRow> {
    return tx.lgxChecklistTemplate.create({ data });
  }

  async update(
    tx: Tx,
    id: string,
    expectedVersion: number,
    data: Prisma.LgxChecklistTemplateUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await tx.lgxChecklistTemplate.updateMany({
      where: { id, version: expectedVersion },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  }
}
