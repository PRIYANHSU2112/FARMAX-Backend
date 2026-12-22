import { isSuperAdmin } from '@farmx/common/auth';
import type { StatsRange } from '@farmx/common/stats';
import type { ApprovalSla } from '@farmx/common/metrics';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn } from '../../adapters/clock.js';
import { type AdvertiserView, UNCOVERED, licenceUntilFor } from '../advertisers/index.js';
import type { Actor } from '../audit/index.js';
import { type BookingRow, GATE_STATUS, type Gate, gateOf } from '../bookings/index.js';
import { REJECT_CODES, RETURN_CODES, toCreativeView } from '../creatives/index.js';

type Deps = Pick<
  Cradle,
  | 'bookingsService'
  | 'creativesService'
  | 'advertisersService'
  | 'accessClient'
  | 'runInTransaction'
>;
type StaffActor = Actor & { userId: string };

export const DECISIONS = [
  'authorize',
  'reject',
  'approve-content',
  'return',
  'send-to-clinical',
  'clinical-approve',
  'clinical-return',
] as const;
export type Decision = (typeof DECISIONS)[number];

export interface DecisionInput {
  expectedVersion: number;
  note?: string;
  codes?: string[];
  suggestedText?: string;
}

/** The permission each gate's reviewer holds (FR-ADS-06/07; P18 Ad Ops, P19 content). */
export const GATE_PERMISSION: Record<Gate, string> = {
  AUTHORIZATION: 'ads.authorize',
  VALIDATION: 'ads.validate',
  CLINICAL: 'ads.clinical_review',
};

/** Where each decision is taken (reject: at every gate). */
const DECISION_GATES: Record<Decision, readonly Gate[]> = {
  authorize: ['AUTHORIZATION'],
  reject: ['AUTHORIZATION', 'VALIDATION', 'CLINICAL'],
  'approve-content': ['VALIDATION'],
  return: ['VALIDATION'],
  'send-to-clinical': ['VALIDATION'],
  'clinical-approve': ['CLINICAL'],
  'clinical-return': ['CLINICAL'],
};

interface GateCheck {
  key: 'ADVERTISER_ACTIVE' | 'KYC' | 'LICENCES' | 'CAPACITY';
  passed: boolean;
  /** A failing blocking check stops authorisation; the others are for the reviewer to judge. */
  blocking: boolean;
  detail: string;
}

/** Gate 1 checks (KYC, licences, capacity): computed, never typed in. */
export function gateChecks(a: AdvertiserView, b: BookingRow): GateCheck[] {
  const end = b.endDate === null ? null : fromDateColumn(b.endDate);
  // D-79: linked vendors are checked for the booking's category; no licence needed → passes.
  const until = licenceUntilFor(a, b.categoryId);
  const notNeeded = a.licenceValidity !== null && until === null;
  const licenceOk = notNeeded || (until !== null && (end === null || until >= end));
  return [
    {
      key: 'ADVERTISER_ACTIVE',
      passed: a.status === 'ACTIVE',
      blocking: true,
      detail: a.status,
    },
    {
      key: 'KYC',
      passed: a.kycVerifiedAt !== null,
      blocking: true,
      detail: a.kycVerifiedAt === null ? 'KYC not verified' : `Verified ${a.kycVerifiedAt}`,
    },
    {
      key: 'LICENCES',
      passed: licenceOk,
      // An expired licence blocks; none on file is for the authoriser to judge (not every ad needs one).
      blocking: until !== null,
      detail: notNeeded
        ? 'No licence needed for this category'
        : until === null
          ? 'No licence on file'
          : until === UNCOVERED
            ? 'No valid licence covers this category'
            : `Valid until ${until}${licenceOk ? '' : ` (the booking ends ${String(end)})`}`,
    },
    {
      key: 'CAPACITY',
      passed: b.paidAt !== null,
      blocking: true,
      detail: `${String(b.seatMandals.length)} mandal(s) × ${String(b.days.length)} day(s) sold`,
    },
  ];
}

const sodBlock = (b: BookingRow, gate: Gate, userId: string): string | null => {
  if (gate !== 'AUTHORIZATION' && b.authorizedBy === userId) return 'You authorised this booking';
  if (gate === 'CLINICAL' && b.validatedBy === userId) return 'You validated this content';
  return null;
};

/**
 * Review queue and the seven decisions (D-73 Phase 3): authorisation (Ad Ops) → content validation
 * (a different person) → Clinical Lead for Rx / disease claims (a third person). Every decision is
 * one transaction on the locked booking: status, actor, timeline row with codes, outbox event;
 * a rejection refunds everything to the source that paid. The SLA clock runs in working time.
 */
export class ReviewsService {
  constructor(private readonly deps: Deps) {}

  /** D-76 #74: SLA of one review gate. */
  gateSla(gate: Gate, range: StatsRange): Promise<ApprovalSla> {
    return this.deps.bookingsService.gateSla(gate, range);
  }

  async queue(actor: StaffActor, gate: Gate, page: { cursor?: string; limit: number }) {
    const [result, counts] = await Promise.all([
      this.deps.bookingsService.reviewQueue({
        status: GATE_STATUS[gate],
        hideActor: actor.userId,
        ...page,
      }),
      this.deps.bookingsService.queueCounts(),
    ]);
    const names = await this.deps.advertisersService.namesOf(
      result.items.map((b) => b.advertiserId),
    );
    const now = Date.now();
    return {
      items: result.items.map((b) => ({
        ...b,
        advertiserName: names.get(b.advertiserId) ?? null,
        overdue: b.review.slaDueAt !== null && Date.parse(b.review.slaDueAt) < now,
      })),
      nextCursor: result.nextCursor,
      counts,
    };
  }

  /** Everything a reviewer needs for one booking, and which decisions the caller may take. */
  async view(actor: StaffActor, id: string) {
    const booking = await this.deps.bookingsService.detail(id);
    const row = await this.lockFree(id);
    const [advertiser, creative, allowed] = await Promise.all([
      this.deps.advertisersService.get(row.advertiserId),
      row.creativeId === null ? null : this.deps.creativesService.find(row.creativeId),
      this.permissions(actor.userId),
    ]);
    const checks = gateChecks(advertiser, row);
    const gate = gateOf(row.status) ?? null;
    return {
      booking,
      gate,
      advertiser: {
        id: advertiser.id,
        name: advertiser.name,
        legalName: advertiser.legalName,
        gstin: advertiser.gstin,
        status: advertiser.status,
        kycVerifiedAt: advertiser.kycVerifiedAt,
        licences: advertiser.licences,
        licenceValidUntil: advertiser.licenceValidUntil,
      },
      checks,
      creative: creative === null ? null : toCreativeView(creative),
      claimCheck: {
        ...(await this.deps.creativesService.claimCheck(creative)),
        // The approved label text comes with the catalogue label feature (Future).
        labelClaim: null,
      },
      actions: DECISIONS.map((decision) => {
        const reason = this.blocked(decision, row, actor, allowed, checks);
        return { decision, allowed: reason === null, reason };
      }),
      returnCodes: Object.entries(RETURN_CODES).map(([code, label]) => ({ code, label })),
      rejectCodes: Object.entries(REJECT_CODES).map(([code, label]) => ({ code, label })),
    };
  }

  async decide(actor: StaffActor, id: string, decision: Decision, input: DecisionInput) {
    const gateNow = gateOf((await this.lockFree(id)).status);
    const allowed = await this.permissions(actor.userId);
    const nextGate: Gate | null =
      decision === 'authorize'
        ? 'VALIDATION'
        : decision === 'send-to-clinical'
          ? 'CLINICAL'
          : decision === 'approve-content'
            ? 'CLINICAL'
            : null;
    const nextDue = nextGate === null ? null : await this.deps.bookingsService.slaDue(nextGate);
    const before = await this.deps.runInTransaction(async (tx) => {
      const { bookingsService } = this.deps;
      const b = await bookingsService.lock(tx, id);
      if (b === null) throw new NotFoundError('Booking');
      if (b.version !== input.expectedVersion)
        throw new ConflictError('Changed meanwhile; reload the booking', {
          details: { reason: 'VERSION_CONFLICT', version: b.version },
        });
      const gate = gateOf(b.status);
      if (gate === undefined || gate !== gateNow || !DECISION_GATES[decision].includes(gate))
        throw new ConflictError(`Not possible while the booking is ${b.status}`, {
          details: { reason: 'NOT_AT_THIS_GATE', status: b.status },
        });
      const advertiser = await this.deps.advertisersService.get(b.advertiserId);
      const reason = this.blocked(decision, b, actor, allowed, gateChecks(advertiser, b));
      if (reason === 'NO_PERMISSION') throw new ForbiddenError();
      if (reason === 'SAME_PERSON')
        throw new ForbiddenError(sodBlock(b, gate, actor.userId) ?? 'Another person decides', {
          details: { reason: 'SAME_PERSON' },
        });
      if (reason === 'GATE_CHECKS_FAILED')
        throw new ConflictError('Authorisation checks fail', {
          details: {
            reason,
            checks: gateChecks(advertiser, b).filter((c) => c.blocking && !c.passed),
          },
        });
      this.checkInput(decision, input);
      const now = new Date();
      const step = {
        actorId: actor.userId,
        correlationId: actor.requestId ?? b.id,
        gate,
        ...(input.note === undefined ? {} : { note: input.note }),
        codes: input.codes ?? [],
        suggestedText: input.suggestedText ?? null,
      };
      const clock = (due: Date | null) => ({
        gateEnteredAt: due === null ? null : now,
        slaDueAt: due,
        slaBreachedAt: null,
      });
      switch (decision) {
        case 'authorize':
          return bookingsService.applyDecision(tx, b, 'PENDING_VALIDATION', {
            ...step,
            action: 'AUTHORIZED',
            data: { authorizedBy: actor.userId, authorizedAt: now, ...clock(nextDue) },
          });
        case 'approve-content':
          return bookingsService.applyDecision(
            tx,
            b,
            b.needsClinical ? 'PENDING_CLINICAL' : 'SCHEDULED',
            {
              ...step,
              action: 'CONTENT_APPROVED',
              data: {
                validatedBy: actor.userId,
                validatedAt: now,
                ...clock(b.needsClinical ? nextDue : null),
              },
            },
          );
        case 'send-to-clinical':
          return bookingsService.applyDecision(tx, b, 'PENDING_CLINICAL', {
            ...step,
            action: 'SENT_TO_CLINICAL',
            data: {
              validatedBy: actor.userId,
              validatedAt: now,
              needsClinical: true,
              ...clock(nextDue),
            },
          });
        case 'clinical-approve':
          return bookingsService.applyDecision(tx, b, 'SCHEDULED', {
            ...step,
            action: 'CLINICAL_APPROVED',
            data: { clinicalBy: actor.userId, clinicalAt: now, ...clock(null) },
          });
        case 'return':
        case 'clinical-return':
          return bookingsService.applyDecision(tx, b, 'RETURNED', {
            ...step,
            action: decision === 'return' ? 'RETURNED' : 'CLINICAL_RETURNED',
            data: {
              returnCodes: input.codes ?? [],
              returnCount: { increment: 1 },
              ...clock(null),
            },
          });
        case 'reject': {
          const rejected = await bookingsService.applyDecision(tx, b, 'REJECTED', {
            ...step,
            action: 'REJECTED',
            data: { statusReason: input.note ?? null, ...clock(null) },
          });
          await bookingsService.refundAll(
            tx,
            rejected,
            'SOURCE',
            'REJECTED',
            actor.userId,
            step.correlationId,
          );
          return rejected;
        }
      }
    });
    await this.deps.bookingsService.scheduleSla(before);
    return this.deps.bookingsService.detail(id);
  }

  private checkInput(decision: Decision, input: DecisionInput): void {
    const needsCodes = decision === 'reject' || decision.endsWith('return');
    const valid: Record<string, string> =
      decision === 'reject' ? REJECT_CODES : needsCodes ? RETURN_CODES : {};
    const issues: { path: string; message: string }[] = [];
    if (needsCodes && (input.codes ?? []).length === 0)
      issues.push({ path: 'body.codes', message: 'pick at least one code' });
    for (const code of input.codes ?? [])
      if (!(code in valid))
        issues.push({ path: 'body.codes', message: `${code} is not allowed here` });
    if ((needsCodes || decision === 'send-to-clinical') && (input.note ?? '').length === 0)
      issues.push({ path: 'body.note', message: 'is required' });
    if (issues.length > 0) throw new ValidationError(issues);
  }

  /** null = the caller may take this decision now; else why not. */
  private blocked(
    decision: Decision,
    b: BookingRow,
    actor: { userId: string; roles?: readonly string[] | undefined },
    allowed: Set<string>,
    checks: GateCheck[],
  ): 'NOT_AT_THIS_GATE' | 'NO_PERMISSION' | 'SAME_PERSON' | 'GATE_CHECKS_FAILED' | null {
    const gate = gateOf(b.status);
    if (gate === undefined || !DECISION_GATES[decision].includes(gate)) return 'NOT_AT_THIS_GATE';
    if (!allowed.has(GATE_PERMISSION[gate])) return 'NO_PERMISSION';
    if (!isSuperAdmin(actor) && sodBlock(b, gate, actor.userId) !== null) return 'SAME_PERSON';
    if (decision === 'authorize' && checks.some((c) => c.blocking && !c.passed))
      return 'GATE_CHECKS_FAILED';
    return null;
  }

  private async permissions(userId: string): Promise<Set<string>> {
    const keys = Object.values(GATE_PERMISSION);
    const has = await Promise.all(keys.map((k) => this.deps.accessClient.hasPermission(userId, k)));
    return new Set(keys.filter((_, i) => has[i]));
  }

  /** The booking as it is now, read without a lock (the decision re-reads it locked). */
  private async lockFree(id: string): Promise<BookingRow> {
    const row = await this.deps.bookingsService.find(id);
    if (row === null) throw new NotFoundError('Booking');
    return row;
  }
}
