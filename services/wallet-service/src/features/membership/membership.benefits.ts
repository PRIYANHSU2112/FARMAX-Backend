import { AppError, ErrorCode } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import {
  type BenefitType,
  LIVE_BENEFITS,
  QUANTITY_BENEFITS,
  heldTier,
  periodOf,
} from './membership.rules.js';
import type {
  AccountRow,
  ConsumeResult,
  MemberBenefitsView,
  ProgramRow,
  UsageItem,
} from './membership.types.js';

type Deps = Pick<
  Cradle,
  'membershipRepository' | 'membershipProgramsService' | 'runInTransaction' | 'settingsService'
>;

type Tier = ProgramRow['tiers'][number];
type BenefitRow = Tier['benefits'][number];

interface Held {
  program: ProgramRow;
  tier: Tier;
  account: AccountRow | null;
  /** LIVE benefits of the held tier only. */
  benefits: BenefitRow[];
}

const OFF: MemberBenefitsView = {
  launched: false,
  tierCode: null,
  tierName: null,
  rank: 0,
  programVersion: null,
  benefits: [],
  usage: [],
};

/**
 * D-72: the benefits owner services apply (order-service checkout, vet-service consults) and the
 * quantity allowances (free tele-consults) counted in `membership_benefit_uses`. A use is keyed by
 * the owner's record (`refId`), so repeats are idempotent and a released use can come back.
 */
export class MembershipBenefitsService {
  constructor(private readonly deps: Deps) {}

  /** The tier held now (GRACE keeps its benefits); null = programme off or account closed. */
  private async held(userId: string, tx?: Tx): Promise<Held | null> {
    const s = await this.deps.settingsService.current(tx);
    if (!s.membershipLaunched) return null;
    const program = await this.deps.membershipProgramsService.active(tx);
    const base = program?.tiers[0];
    if (program === null || base === undefined) return null;
    const account = await this.deps.membershipRepository.accountOf(userId, tx);
    if (account?.status === 'CLOSED') return null;
    const code = heldTier(program.tiers, account?.tierCode ?? base.code).code;
    const tier = program.tiers.find((t) => t.code === code) ?? base;
    return {
      program,
      tier,
      account,
      benefits: tier.benefits.filter((b) => LIVE_BENEFITS.has(b.type)),
    };
  }

  private async usageOf(userId: string, h: Held, now: Date, tx?: Tx): Promise<UsageItem[]> {
    const items: UsageItem[] = [];
    for (const b of h.benefits) {
      if (!QUANTITY_BENEFITS.has(b.type) || b.quantity === null) continue;
      const p = periodOf(b.period, now, h.account?.validUntil ?? null);
      const used = await this.deps.membershipRepository.countActiveUses(userId, b.type, p.key, tx);
      items.push({
        type: b.type,
        quantity: b.quantity,
        used,
        remaining: Math.max(0, b.quantity - used),
        period: b.period,
        resetsOn: p.resetsOn,
      });
    }
    return items;
  }

  /** Customer status `usage` block (empty when the programme is off). */
  async usage(userId: string, now = new Date()): Promise<UsageItem[]> {
    const h = await this.held(userId);
    return h === null ? [] : this.usageOf(userId, h, now);
  }

  /** GET /internal/membership/benefits/:userId. */
  async forUser(userId: string, now = new Date()): Promise<MemberBenefitsView> {
    const h = await this.held(userId);
    if (h === null) return OFF;
    return {
      launched: true,
      tierCode: h.tier.code,
      tierName: h.tier.name,
      rank: h.tier.rank,
      programVersion: h.program.versionNo,
      benefits: h.benefits.map((b) => ({
        type: b.type,
        label: b.label,
        percentBp: b.percentBp,
        quantity: b.quantity,
        period: b.period,
        minOrderPaise: b.minOrderPaise === null ? null : Number(b.minOrderPaise),
      })),
      usage: await this.usageOf(userId, h, now),
    };
  }

  /**
   * Use one allowance for `refId` (a consultation). Same refId ACTIVE → the same answer; RELEASED →
   * ACTIVE again only if the current period still has room. Serialised per user.
   */
  async consume(
    input: { userId: string; type: BenefitType; refId: string },
    now = new Date(),
  ): Promise<ConsumeResult> {
    const repo = this.deps.membershipRepository;
    return this.deps.runInTransaction(async (tx) => {
      await repo.lockBenefitUser(tx, input.userId);
      const existing = await repo.useByRef(tx, input.type, input.refId);
      if (existing !== null && existing.userId !== input.userId)
        throw new AppError(ErrorCode.CONFLICT, 'This reference belongs to another user', 409, {
          details: { reason: 'REF_OTHER_USER' },
        });
      const h = await this.held(input.userId, tx);
      const b = h?.benefits.find((x) => x.type === input.type);
      const p = b === undefined ? null : periodOf(b.period, now, h?.account?.validUntil ?? null);
      const used = p === null ? 0 : await repo.countActiveUses(input.userId, input.type, p.key, tx);
      const quantity = b?.quantity ?? 0;
      if (existing?.status === 'ACTIVE')
        return {
          granted: true,
          remaining: Math.max(0, quantity - used),
          resetsOn: p?.resetsOn ?? null,
        };
      if (b === undefined || p === null || quantity === 0)
        return { granted: false, reason: 'NO_BENEFIT', resetsOn: null };
      if (used >= quantity) return { granted: false, reason: 'USED_UP', resetsOn: p.resetsOn };
      if (existing === null)
        await repo.insertUse(tx, {
          userId: input.userId,
          type: input.type,
          refId: input.refId,
          periodKey: p.key,
        });
      else await repo.reactivateUse(tx, existing.id, p.key);
      return { granted: true, remaining: quantity - used - 1, resetsOn: p.resetsOn };
    });
  }

  /** Give one use back (cancelled / expired consult). Idempotent; unknown refId → false. */
  async release(input: { type: BenefitType; refId: string }): Promise<{ released: boolean }> {
    return {
      released: await this.deps.membershipRepository.releaseUse(
        input.type,
        input.refId,
        new Date(),
      ),
    };
  }
}
