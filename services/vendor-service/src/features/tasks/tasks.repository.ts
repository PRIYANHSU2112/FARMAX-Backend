import { type Tx, cursorArgs } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type TaskRow = Prisma.VndTaskGetPayload<object>;

/** vendor_tasks: one row per subject (dedupeKey). */
export class TasksRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  /** Opens the task unless one with this key exists (any status). True = newly opened. */
  async open(tx: Tx, data: { kind: string; vendorId: string | null; refId: string | null; dedupeKey: string; title: string; payload: object; dueOn: Date | null }): Promise<boolean> {
    const r = await tx.vndTask.createMany({ data: [{ ...data, payload: data.payload }], skipDuplicates: true });
    return r.count === 1;
  }

  find(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).vndTask.findUnique({ where: { id } });
  }

  async close(tx: Tx, id: string, version: number, data: { status: 'DONE' | 'DISMISSED'; doneBy: string; note: string }): Promise<boolean> {
    const r = await tx.vndTask.updateMany({ where: { id, version, status: 'OPEN' }, data: { ...data, doneAt: new Date(), version: { increment: 1 } } });
    return r.count === 1;
  }

  /** The OPEN task with this dedupe key → DONE (the decision that finishes it was made elsewhere). */
  async closeByKey(tx: Tx, dedupeKey: string, data: { doneBy: string; note: string }): Promise<boolean> {
    const r = await tx.vndTask.updateMany({ where: { dedupeKey, status: 'OPEN' }, data: { ...data, status: 'DONE', doneAt: new Date(), version: { increment: 1 } } });
    return r.count > 0;
  }

  list(q: { kind?: string; status?: string; vendorId?: string; cursor?: string; limit: number }) {
    return this.deps.db.vndTask.findMany({
      where: {
        ...(q.kind === undefined ? {} : { kind: q.kind }),
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    });
  }
}
