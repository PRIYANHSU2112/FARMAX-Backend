import { NotFoundError } from '@farmx/common/errors';
import { type RunInTransaction, isUniqueViolation } from '@farmx/database';

import { type Caller, actorOf } from '../../middleware/guards.js';
import { conflict, versionConflict } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { ChecklistsRepository, TemplateRow } from './checklists.repository.js';
import { type ChecklistItem, DEFAULT_TEMPLATES } from './checklists.rules.js';

interface Deps {
  checklistsRepository: ChecklistsRepository;
  auditService: AuditService;
  runInTransaction: RunInTransaction;
}

type AppliesTo = 'ALL' | 'REFRIGERATED';

const view = (t: TemplateRow) => ({
  id: t.id,
  code: t.code,
  name: t.name,
  appliesTo: t.appliesTo,
  items: t.items as unknown as ChecklistItem[],
  status: t.status,
  version: t.version,
  updatedBy: t.updatedBy,
  updatedAt: t.updatedAt.toISOString(),
});

/**
 * Start-of-shift checklists (D-67 Phase 2 masters). The newest ACTIVE template per kind (ALL /
 * REFRIGERATED) is used; without one, the built-in default applies.
 */
export class ChecklistsService {
  constructor(private readonly deps: Deps) {}

  /** Items for a vehicle: ALL + (REFRIGERATED when the body is refrigerated). */
  async forVehicle(refrigerated: boolean) {
    const active = await this.deps.checklistsRepository.active();
    const pick = (kind: AppliesTo) => {
      const t = active.find((a) => a.appliesTo === kind);
      return t === undefined
        ? { code: DEFAULT_TEMPLATES[kind].code, version: 0, items: DEFAULT_TEMPLATES[kind].items }
        : { code: t.code, version: t.version, items: t.items as unknown as ChecklistItem[] };
    };
    const parts = refrigerated ? [pick('ALL'), pick('REFRIGERATED')] : [pick('ALL')];
    return {
      templates: parts.map(({ code, version }) => ({ code, version })),
      items: parts.flatMap((p) => p.items),
    };
  }

  async list(status?: string) {
    return (await this.deps.checklistsRepository.list(status)).map(view);
  }

  async create(
    caller: Caller,
    input: { code: string; name: string; appliesTo: AppliesTo; items: ChecklistItem[] },
  ) {
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const t = await this.deps.checklistsRepository.create(tx, {
          code: input.code,
          name: input.name,
          appliesTo: input.appliesTo,
          items: input.items as unknown as object[],
          updatedBy: caller.userId,
        });
        await this.deps.auditService.record(tx, actorOf(caller), {
          action: 'checklist.created',
          targetType: 'checklist',
          targetId: t.id,
          after: view(t),
        });
        return view(t);
      });
    } catch (error) {
      if (isUniqueViolation(error))
        throw conflict('CODE_TAKEN', `Code ${input.code} is already used`);
      throw error;
    }
  }

  async update(
    caller: Caller,
    id: string,
    input: {
      name?: string;
      items?: ChecklistItem[];
      status?: 'ACTIVE' | 'RETIRED';
      expectedVersion: number;
      reason: string;
    },
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const repo = this.deps.checklistsRepository;
      const before = await repo.find(id, tx);
      if (before === null) throw new NotFoundError('Checklist template');
      const { expectedVersion, reason, items, ...rest } = input;
      const ok = await repo.update(tx, id, expectedVersion, {
        ...rest,
        ...(items === undefined ? {} : { items: items as unknown as object[] }),
        updatedBy: caller.userId,
      });
      if (!ok) throw versionConflict(before.version);
      const after = await repo.find(id, tx);
      if (after === null) throw new NotFoundError('Checklist template');
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'checklist.updated',
        targetType: 'checklist',
        targetId: id,
        before: view(before),
        after: view(after),
        reason,
      });
      return view(after);
    });
  }
}
