import { type Tx, cursorArgs } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type SagaRow = Prisma.VndSagaGetPayload<{ include: { steps: true } }>;

const WITH_STEPS = { steps: { orderBy: { step: 'asc' } } } as const;

/** vendor_sagas + vendor_saga_steps. Step updates are short single-row writes (no long transactions). */
export class SagasRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  find(id: string, tx?: Tx): Promise<SagaRow | null> {
    return (tx ?? this.db).vndSaga.findUnique({ where: { id }, include: WITH_STEPS });
  }

  /** The newest run of a subject (any status). */
  latest(kind: string, sourceId: string, tx?: Tx) {
    return (tx ?? this.db).vndSaga.findFirst({ where: { kind, sourceId }, orderBy: { runNo: 'desc' }, include: WITH_STEPS });
  }

  create(tx: Tx, data: { kind: string; sourceId: string; runNo: number; vendorId: string | null; input: object; startedBy: string | null }, steps: readonly string[]) {
    return tx.vndSaga.create({
      data: { ...data, input: data.input, steps: { create: steps.map((name, i) => ({ step: i + 1, name })) } },
      include: WITH_STEPS,
    });
  }

  async stepResult(sagaId: string, step: number, status: 'DONE' | 'SKIPPED' | 'UNDONE', result: object | null): Promise<void> {
    await this.db.vndSagaStep.update({
      where: { sagaId_step: { sagaId, step } },
      data: { status, lastError: null, doneAt: new Date(), ...(result === null ? {} : { result: result }) },
    });
  }

  async stepFailed(sagaId: string, step: number, attempts: number, error: string): Promise<void> {
    await this.db.vndSagaStep.update({ where: { sagaId_step: { sagaId, step } }, data: { status: 'FAILED', attempts, lastError: error.slice(0, 500) } });
  }

  async resetStep(tx: Tx, sagaId: string, step: number): Promise<void> {
    await tx.vndSagaStep.update({ where: { sagaId_step: { sagaId, step } }, data: { status: 'PENDING', attempts: 0, lastError: null } });
  }

  /** Status change guarded by the status the caller saw (false = someone else moved it). */
  async setStatus(id: string, from: readonly string[], data: { status: string; lastError?: string | null; vendorId?: string; finishedAt?: Date | null }, tx?: Tx): Promise<boolean> {
    const r = await (tx ?? this.db).vndSaga.updateMany({
      where: { id, status: { in: [...from] } },
      data: { ...data, ...(data.lastError === undefined ? {} : { lastError: data.lastError?.slice(0, 500) ?? null }), version: { increment: 1 } },
    });
    return r.count === 1;
  }

  async setVendor(id: string, vendorId: string): Promise<void> {
    await this.db.vndSaga.updateMany({ where: { id, vendorId: null }, data: { vendorId } });
  }

  list(q: { status?: string; kind?: string; sourceId?: string; cursor?: string; limit: number }) {
    return this.db.vndSaga.findMany({
      where: {
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.kind === undefined ? {} : { kind: q.kind }),
        ...(q.sourceId === undefined ? {} : { sourceId: q.sourceId }),
      },
      orderBy: { id: 'desc' },
      include: WITH_STEPS,
      ...cursorArgs(q),
    });
  }

  /** RUNNING sagas nobody touched since `before` (the sweeper restarts them). */
  stale(before: Date) {
    return this.db.vndSaga.findMany({ where: { status: 'RUNNING', updatedAt: { lt: before } }, select: { id: true }, take: 100, orderBy: { updatedAt: 'asc' } });
  }

  async touch(id: string): Promise<void> {
    await this.db.vndSaga.updateMany({ where: { id, status: 'RUNNING' }, data: { updatedAt: new Date() } });
  }
}
