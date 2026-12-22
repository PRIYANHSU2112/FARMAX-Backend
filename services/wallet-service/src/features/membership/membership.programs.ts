import { isSuperAdmin } from '@farmx/common/auth';
import type { StatsRange } from '@farmx/common/stats';
import { type ApprovalSla, approvalSlaOf } from '@farmx/common/metrics';
import {
  AppError,
  ErrorCode,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Actor } from '../audit/index.js';
import { LIVE_BENEFITS, programProblems } from './membership.rules.js';
import type {
  BenefitView,
  ProgramInput,
  ProgramRow,
  ProgramView,
  TierInput,
} from './membership.types.js';

type Deps = Pick<
  Cradle,
  'membershipRepository' | 'runInTransaction' | 'settingsService' | 'auditService' | 'config'
>;

const CACHE_MS = 15_000;
const PUBLISH_SKEW_MS = 60_000;

const refuse = (status: number, message: string, reason: string, extra: object = {}) =>
  new AppError(status === 422 ? ErrorCode.VALIDATION_ERROR : ErrorCode.CONFLICT, message, status, {
    details: { reason, ...extra },
  });

const num = (v: bigint | null): number | null => (v === null ? null : Number(v));

export const benefitView = (b: ProgramRow['tiers'][number]['benefits'][number]): BenefitView => ({
  type: b.type,
  label: b.label,
  lapseLabel: b.lapseLabel,
  percentBp: b.percentBp,
  amountPaise: num(b.amountPaise),
  quantity: b.quantity,
  period: b.period,
  minOrderPaise: num(b.minOrderPaise),
  hoursEarly: b.hoursEarly,
  deliveryMode: b.deliveryMode,
  maxWeightGrams: b.maxWeightGrams,
  maxDistanceKm: b.maxDistanceKm,
  coldPercentBp: b.coldPercentBp,
  afterQuotaPercentBp: b.afterQuotaPercentBp,
  availability: LIVE_BENEFITS.has(b.type) ? 'LIVE' : 'COMING_SOON',
});

const summaryView = (p: Omit<ProgramRow, 'tiers'>): Omit<ProgramView, 'tiers'> => ({
  id: p.id,
  versionNo: p.versionNo,
  status: p.status,
  effectiveFrom: p.effectiveFrom?.toISOString() ?? null,
  validityMonths: p.validityMonths,
  graceDays: p.graceDays,
  lapseNoticeDays: p.lapseNoticeDays,
  note: p.note,
  createdBy: p.createdBy,
  updatedBy: p.updatedBy,
  publishedBy: p.publishedBy,
  publishedAt: p.publishedAt?.toISOString() ?? null,
  version: p.version,
  createdAt: p.createdAt.toISOString(),
  updatedAt: p.updatedAt.toISOString(),
});

export const programView = (p: ProgramRow): ProgramView => ({
  ...summaryView(p),
  tiers: p.tiers.map((t) => ({
    code: t.code,
    name: t.name,
    rank: t.rank,
    thresholdPaise: Number(t.thresholdPaise),
    benefits: t.benefits.map(benefitView),
  })),
});

/** Program rows → editable input (clone of the active version). */
const toTierInputs = (p: ProgramRow): TierInput[] =>
  p.tiers.map((t) => ({
    code: t.code,
    name: t.name,
    rank: t.rank,
    thresholdPaise: Number(t.thresholdPaise),
    benefits: t.benefits.map((b) => ({
      type: b.type,
      label: b.label,
      lapseLabel: b.lapseLabel,
      percentBp: b.percentBp,
      amountPaise: num(b.amountPaise),
      quantity: b.quantity,
      period: b.period,
      minOrderPaise: num(b.minOrderPaise),
      hoursEarly: b.hoursEarly,
      deliveryMode: b.deliveryMode,
      maxWeightGrams: b.maxWeightGrams,
      maxDistanceKm: b.maxDistanceKm,
      coldPercentBp: b.coldPercentBp,
      afterQuotaPercentBp: b.afterQuotaPercentBp,
    })),
  }));

const structure = (
  rules: { validityMonths: number; graceDays: number; lapseNoticeDays: number },
  tiers: TierInput[],
) => {
  const problems = programProblems(
    {
      ...rules,
      tiers: tiers.map((t) => ({ ...t, thresholdPaise: BigInt(t.thresholdPaise) })),
    },
    { holdDays: 0, previousCodes: [] },
  );
  if (problems.length > 0)
    throw new ValidationError(problems.map((message) => ({ path: 'body.tiers', message })));
};

/**
 * Membership program versions (D-71 M2): one DRAFT at a time (partial unique index), publish by a
 * second person with `wallet.approve`, PUBLISHED / DISCARDED immutable (DB trigger). The version in
 * force is the latest PUBLISHED with effectiveFrom ≤ now; it is memoised until min(15 s, the next
 * scheduled switch), so every replica changes over at effectiveFrom.
 */
export class MembershipProgramsService {
  private cached: { until: number; value: ProgramRow | null } | undefined;

  constructor(private readonly deps: Deps) {}

  /** The version in force. Inside a transaction pass `tx` on a miss (pool-safety). */
  async active(tx?: Tx): Promise<ProgramRow | null> {
    const now = Date.now();
    if (this.cached !== undefined && now < this.cached.until) return this.cached.value;
    const { program, nextSwitch } = await this.deps.membershipRepository.active(new Date(now), tx);
    const until = Math.min(now + CACHE_MS, nextSwitch?.getTime() ?? Infinity);
    this.cached = { until, value: program };
    return program;
  }

  invalidate(): void {
    this.cached = undefined;
  }

  /** D-76 #74: programme drafts waiting to be published by a second admin (one working day). */
  publishSla(range: StatsRange): Promise<ApprovalSla> {
    return approvalSlaOf(
      range,
      (gte, lt) => this.deps.membershipRepository.programSlaRows(gte, lt),
      this.deps.config.SLA_HOLIDAYS,
    );
  }

  async list(status?: ProgramView['status']): Promise<Omit<ProgramView, 'tiers'>[]> {
    const rows = await this.deps.membershipRepository.versions(status);
    return rows.map(summaryView);
  }

  async get(id: string): Promise<ProgramView> {
    const p = await this.deps.membershipRepository.version(id);
    if (p === null) throw new NotFoundError('Program version');
    return programView(p);
  }

  /** New DRAFT; without `tiers` it clones the version in force. */
  async create(actor: Actor & { userId: string }, input: ProgramInput): Promise<ProgramView> {
    const base = input.tiers === undefined ? await this.active() : null;
    if (input.tiers === undefined && base === null)
      throw refuse(422, 'No program is in force to clone: send the tiers', 'NOTHING_TO_CLONE');
    const tiers = input.tiers ?? (base === null ? [] : toTierInputs(base));
    const graceDays = input.graceDays ?? base?.graceDays;
    if (graceDays === undefined)
      throw new ValidationError([{ path: 'body.graceDays', message: '"graceDays" is required' }]);
    const rules = {
      validityMonths: input.validityMonths ?? base?.validityMonths ?? 12,
      graceDays,
      lapseNoticeDays: input.lapseNoticeDays ?? base?.lapseNoticeDays ?? 7,
    };
    structure(rules, tiers);
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const p = await this.deps.membershipRepository.createDraft(
          tx,
          {
            ...rules,
            note: input.note ?? null,
            createdBy: actor.userId,
            updatedBy: actor.userId,
          },
          tiers,
        );
        await this.audit(
          tx,
          actor,
          'membership.program.create',
          p.id,
          null,
          programView(p),
          input.reason,
        );
        return programView(p);
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw refuse(409, 'Another draft exists: edit or discard it first', 'DRAFT_EXISTS');
      throw err;
    }
  }

  async update(
    actor: Actor & { userId: string },
    id: string,
    ifMatch: number | undefined,
    input: ProgramInput,
  ): Promise<ProgramView> {
    return this.deps.runInTransaction(async (tx) => {
      const p = await this.mustDraft(tx, id, ifMatch);
      const tiers = input.tiers ?? toTierInputs(p);
      const rules = {
        validityMonths: input.validityMonths ?? p.validityMonths,
        graceDays: input.graceDays ?? p.graceDays,
        lapseNoticeDays: input.lapseNoticeDays ?? p.lapseNoticeDays,
      };
      structure(rules, tiers);
      const next = await this.deps.membershipRepository.replaceDraft(
        tx,
        id,
        {
          ...rules,
          ...(input.note === undefined ? {} : { note: input.note }),
          updatedBy: actor.userId,
        },
        tiers,
      );
      await this.audit(
        tx,
        actor,
        'membership.program.update',
        id,
        programView(p),
        programView(next),
        input.reason,
      );
      return programView(next);
    });
  }

  async discard(
    actor: Actor & { userId: string },
    id: string,
    reason: string,
  ): Promise<ProgramView> {
    return this.deps.runInTransaction(async (tx) => {
      const p = await this.mustDraft(tx, id, undefined);
      await this.deps.membershipRepository.setVersionStatus(tx, id, p.version, {
        status: 'DISCARDED',
        updatedBy: actor.userId,
      });
      await this.audit(
        tx,
        actor,
        'membership.program.discard',
        id,
        { status: 'DRAFT' },
        { status: 'DISCARDED' },
        reason,
      );
      return programView(await this.mustVersion(tx, id));
    });
  }

  /** DRAFT → PUBLISHED by a second person (not the creator, not the last editor); plan §5 rules. */
  async publish(
    actor: Actor & { userId: string },
    id: string,
    input: { effectiveFrom?: string; reason: string },
  ): Promise<ProgramView> {
    const view = await this.deps.runInTransaction(async (tx) => {
      const p = await this.mustDraft(tx, id, undefined);
      if (!isSuperAdmin(actor) && (p.createdBy === actor.userId || p.updatedBy === actor.userId))
        throw new ForbiddenError('A program must be published by someone other than its editors');
      const now = Date.now();
      const requested =
        input.effectiveFrom === undefined ? now : new Date(input.effectiveFrom).getTime();
      if (requested < now - PUBLISH_SKEW_MS)
        throw refuse(422, 'effectiveFrom must not be in the past', 'EFFECTIVE_IN_PAST');
      const s = await this.deps.settingsService.current(tx);
      const problems = programProblems(
        { ...p, tiers: p.tiers },
        {
          holdDays: s.pointsHoldDays,
          previousCodes: await this.deps.membershipRepository.lastPublishedCodes(tx),
        },
      );
      if (problems.length > 0)
        throw new ValidationError(problems.map((message) => ({ path: 'program', message })));
      const effectiveFrom = new Date(Math.max(now, requested));
      await this.deps.membershipRepository.setVersionStatus(tx, id, p.version, {
        status: 'PUBLISHED',
        effectiveFrom,
        publishedBy: actor.userId,
        publishedAt: new Date(now),
      });
      await this.audit(
        tx,
        actor,
        'membership.program.publish',
        id,
        { status: 'DRAFT' },
        { status: 'PUBLISHED', effectiveFrom: effectiveFrom.toISOString() },
        input.reason,
      );
      return programView(await this.mustVersion(tx, id));
    });
    this.invalidate();
    return view;
  }

  private async mustVersion(tx: Tx, id: string): Promise<ProgramRow> {
    const p = await this.deps.membershipRepository.version(id, tx);
    if (p === null) throw new NotFoundError('Program version');
    return p;
  }

  private async mustDraft(tx: Tx, id: string, ifMatch: number | undefined): Promise<ProgramRow> {
    const p = await this.deps.membershipRepository.lockVersion(tx, id);
    if (p === null) throw new NotFoundError('Program version');
    if (p.status !== 'DRAFT') throw refuse(409, `The program version is ${p.status}`, 'NOT_DRAFT');
    if (ifMatch !== undefined && ifMatch !== p.version)
      throw refuse(409, 'The draft changed: reload it', 'VERSION_CONFLICT', {
        currentVersion: p.version,
      });
    return p;
  }

  private audit(
    tx: Tx,
    actor: Actor,
    action: string,
    targetId: string,
    before: object | null,
    after: object | null,
    reason: string,
  ) {
    return this.deps.auditService.record(tx, actor, {
      action,
      targetType: 'membership_program',
      targetId,
      before,
      after,
      reason,
    });
  }
}
