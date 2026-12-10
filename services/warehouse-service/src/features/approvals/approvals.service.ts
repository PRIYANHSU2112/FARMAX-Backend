import { ConflictError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { num } from '../../middleware/http.js';
import type { RuleRow } from './approvals.repository.js';
import {
  APPROVAL_SUBJECTS,
  type ApprovalSubject,
  DEFAULT_TIERS,
  type Measure,
  type Tier,
  matchTier,
  tierProblems,
} from './approvals.rules.js';

export interface SubjectView {
  subject: ApprovalSubject;
  tiers: Tier[];
  /** 0 = code defaults (never saved). */
  version: number;
  isDefault: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface TierDecision {
  tier: number;
  permission: string;
  label: string;
}

const toTier = (r: RuleRow): Tier => ({
  tier: r.tier,
  minUnits: r.minUnits,
  minPct: r.minPct === null ? null : num(r.minPct),
  minValue: r.minValue === null ? null : num(r.minValue),
  permission: r.permission,
  label: r.label,
});

/**
 * Approval matrix (D-74 decision 4: admin only, tiered by size). Other features call `evaluate`
 * at submit and again at approve (a request that grew since submit needs the higher tier).
 */
export class ApprovalsService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'approvalsRepository' | 'runInTransaction' | 'auditService'
    >,
  ) {}

  async list(subject?: ApprovalSubject): Promise<SubjectView[]> {
    const subjects = subject === undefined ? APPROVAL_SUBJECTS : [subject];
    const rows = await this.deps.approvalsRepository.rules(subjects);
    return subjects.map((s) =>
      this.view(
        s,
        rows.filter((r) => r.subject === s),
      ),
    );
  }

  /** The tier a request of this size needs (code defaults until the subject is saved). */
  async evaluate(subject: ApprovalSubject, m: Measure, tx?: Tx): Promise<TierDecision> {
    const rows = await this.deps.approvalsRepository.rules([subject], tx);
    const t = matchTier(rows.length > 0 ? rows.map(toTier) : DEFAULT_TIERS[subject], m);
    return { tier: t.tier, permission: t.permission, label: t.label };
  }

  /** One read of the subject's tiers, then a pure tier function (per-line tiers on a variance screen). */
  async evaluator(subject: ApprovalSubject, tx?: Tx): Promise<(m: Measure) => TierDecision> {
    const rows = await this.deps.approvalsRepository.rules([subject], tx);
    const tiers = rows.length > 0 ? rows.map(toTier) : DEFAULT_TIERS[subject];
    return (m) => {
      const t = matchTier(tiers, m);
      return { tier: t.tier, permission: t.permission, label: t.label };
    };
  }

  /** Replaces the subject's tiers (409 VERSION_CONFLICT on a stale version; 422 invalid tiers). */
  async replace(
    caller: Caller,
    subject: ApprovalSubject,
    input: { expectedVersion: number; tiers: Tier[] },
  ): Promise<SubjectView> {
    const problems = tierProblems(input.tiers);
    if (problems.length > 0)
      throw new ValidationError(problems.map((message) => ({ path: 'body.tiers', message })));
    const { approvalsRepository: repo, auditService } = this.deps;
    await this.deps.runInTransaction(async (tx) => {
      await repo.lockSubject(tx, subject);
      const before = await repo.rules([subject], tx);
      const current = before[0]?.version ?? 0;
      if (current !== input.expectedVersion)
        throw new ConflictError('Changed by someone else; reload and retry', {
          details: { reason: 'VERSION_CONFLICT', currentVersion: current },
        });
      const tiers = [...input.tiers].sort((a, b) => a.tier - b.tier);
      await repo.replace(tx, subject, tiers, current + 1, caller.userId);
      await auditService.record(
        tx,
        { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
        {
          action: 'approval_rule.replace',
          targetType: 'approval_rule',
          targetId: subject,
          before: {
            version: current,
            tiers: before.length > 0 ? before.map(toTier) : DEFAULT_TIERS[subject],
          },
          after: { version: current + 1, tiers },
        },
      );
    });
    const [view] = await this.list(subject);
    if (view === undefined) throw new Error('subject vanished');
    return view;
  }

  private view(subject: ApprovalSubject, rows: RuleRow[]): SubjectView {
    const first = rows[0];
    return first === undefined
      ? {
          subject,
          tiers: [...DEFAULT_TIERS[subject]],
          version: 0,
          isDefault: true,
          updatedBy: null,
          updatedAt: null,
        }
      : {
          subject,
          tiers: rows.map(toTier),
          version: first.version,
          isDefault: false,
          updatedBy: first.updatedByUserId,
          updatedAt: first.updatedAt.toISOString(),
        };
  }
}
