import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { istDay } from '../../adapters/clock.js';
import type { Caller } from '../../middleware/guards.js';
import { actorOf, atVersion, inStatus } from '../../shared/helpers.js';

export interface OpenTask {
  kind: string;
  vendorId?: string | null;
  refId?: string | null;
  dedupeKey: string;
  title: string;
  payload?: object;
  dueOn?: Date | null;
}

/**
 * D-79 staff tasks (Duplicate GSTIN, licence re-entry, registry checks, invoice mismatch, …). Tasks
 * never act by themselves: staff do the work and close the task with a note (audited).
 */
export class TasksService {
  constructor(private readonly deps: Pick<Cradle, 'tasksRepository' | 'runInTransaction' | 'auditService' | 'profilesRepository'>) {}

  open(tx: Tx, t: OpenTask): Promise<boolean> {
    return this.deps.tasksRepository.open(tx, {
      kind: t.kind,
      vendorId: t.vendorId ?? null,
      refId: t.refId ?? null,
      dedupeKey: t.dedupeKey.slice(0, 120),
      title: t.title.slice(0, 200),
      payload: t.payload ?? {},
      dueOn: t.dueOn ?? null,
    });
  }

  /** Finish the OPEN task of a decision taken on its own screen (same transaction as the decision). */
  closeByKey(tx: Tx, dedupeKey: string, doneBy: string, note: string): Promise<boolean> {
    return this.deps.tasksRepository.closeByKey(tx, dedupeKey.slice(0, 120), { doneBy, note: note.slice(0, 500) });
  }

  /** #111 monthly (1st, IST): one REGISTRY_CHECK task per ACTIVE vendor; staff record source + time and sign off. */
  async monthlyRegistryTasks(month: string = istDay().slice(0, 7)): Promise<number> {
    let after: string | undefined;
    let opened = 0;
    for (;;) {
      const page = await this.deps.profilesRepository.activeIds(after, 200);
      await this.deps.runInTransaction(async (tx) => {
        for (const v of page)
          if (await this.open(tx, { kind: 'REGISTRY_CHECK', vendorId: v.id, dedupeKey: `REGISTRY_CHECK:${v.id}:${month}`, title: `Monthly registry check ${month}: ${v.tradeName}`, payload: { month } }))
            opened += 1;
      });
      if (page.length < 200) return opened;
      after = page.at(-1)?.id;
    }
  }

  async list(q: { kind?: string; status?: string; vendorId?: string; cursor?: string; limit: number }) {
    return this.deps.tasksRepository.list(q);
  }

  close(caller: Caller, id: string, input: { status: 'DONE' | 'DISMISSED'; version: number; note: string }) {
    return this.deps.runInTransaction(async (tx) => {
      const task = inStatus(atVersion(await this.deps.tasksRepository.find(id, tx), input.version, 'Task'), ['OPEN']);
      await this.deps.tasksRepository.close(tx, id, input.version, { status: input.status, doneBy: caller.userId, note: input.note });
      await this.deps.auditService.record(tx, actorOf(caller), { action: `task.${input.status.toLowerCase()}`, targetType: 'task', targetId: id, after: { kind: task.kind }, reason: input.note });
      return { ...task, status: input.status, doneBy: caller.userId, note: input.note, version: task.version + 1 };
    });
  }
}
