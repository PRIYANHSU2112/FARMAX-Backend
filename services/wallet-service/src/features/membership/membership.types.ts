import type { BenefitPeriod, BenefitType, DeliveryMode } from './membership.rules.js';

export type {
  AccountListRow,
  AccountRow,
  ChangeRow,
  FactRow,
  ProgramRow,
  RunKind,
  RunRow,
} from './membership.repository.js';

/** Admin input: one benefit of a tier (paise as integers). */
export interface BenefitInput {
  type: BenefitType;
  label: string;
  lapseLabel?: string | null;
  percentBp?: number | null;
  amountPaise?: number | null;
  quantity?: number | null;
  period?: BenefitPeriod;
  minOrderPaise?: number | null;
  hoursEarly?: number | null;
  /** D-80 FREE_FREIGHT only. */
  deliveryMode?: DeliveryMode | null;
  maxWeightGrams?: number | null;
  maxDistanceKm?: number | null;
  coldPercentBp?: number | null;
  afterQuotaPercentBp?: number | null;
}

export interface TierInput {
  code: string;
  name: string;
  rank: number;
  thresholdPaise: number;
  benefits: BenefitInput[];
}

/** POST / PUT /admin/membership/programs body. POST without `tiers` clones the active version. */
export interface ProgramInput {
  validityMonths?: number;
  graceDays?: number;
  lapseNoticeDays?: number;
  note?: string | null;
  tiers?: TierInput[];
  reason: string;
}

export interface AccountsFilter {
  tierCode?: string;
  status?: 'ACTIVE' | 'GRACE' | 'CLOSED';
  cursor?: string;
  limit: number;
}

// ── Views ──

export type Availability = 'LIVE' | 'COMING_SOON';

export interface BenefitView {
  type: BenefitType;
  label: string;
  lapseLabel: string | null;
  percentBp: number | null;
  amountPaise: number | null;
  quantity: number | null;
  period: BenefitPeriod;
  minOrderPaise: number | null;
  hoursEarly: number | null;
  /** D-80 FREE_FREIGHT (null for every other type). */
  deliveryMode: DeliveryMode | null;
  maxWeightGrams: number | null;
  maxDistanceKm: number | null;
  coldPercentBp: number | null;
  afterQuotaPercentBp: number | null;
  availability: Availability;
}

export interface TierView {
  code: string;
  name: string;
  rank: number;
  thresholdPaise: number;
  benefits: BenefitView[];
}

export interface ProgramView {
  id: string;
  versionNo: number;
  status: 'DRAFT' | 'PUBLISHED' | 'DISCARDED';
  effectiveFrom: string | null;
  validityMonths: number;
  graceDays: number;
  lapseNoticeDays: number;
  note: string | null;
  createdBy: string;
  updatedBy: string;
  publishedBy: string | null;
  publishedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  tiers: TierView[];
}

/** One quantity benefit's allowance in the current period (D-72). */
export interface UsageItem {
  type: BenefitType;
  quantity: number;
  used: number;
  remaining: number;
  period: BenefitPeriod;
  /** IST day the allowance starts again (null = never). */
  resetsOn: string | null;
}

/** A LIVE benefit as owner services apply it (internal read). */
export interface LiveBenefit {
  type: BenefitType;
  label: string;
  percentBp: number | null;
  quantity: number | null;
  period: BenefitPeriod;
  minOrderPaise: number | null;
  /** FREE_FREIGHT FIXED_FEE: the fee the member pays. */
  amountPaise: number | null;
  /** D-80 FREE_FREIGHT (null for every other type). */
  deliveryMode: DeliveryMode | null;
  maxWeightGrams: number | null;
  maxDistanceKm: number | null;
  coldPercentBp: number | null;
  afterQuotaPercentBp: number | null;
}

/** GET /internal/membership/benefits/:userId (order-service checkout, vet-service consults). */
export interface MemberBenefitsView {
  launched: boolean;
  tierCode: string | null;
  tierName: string | null;
  /** 0 = base tier (not a paying-tier member). */
  rank: number;
  programVersion: number | null;
  benefits: LiveBenefit[];
  usage: UsageItem[];
}

export type ConsumeResult =
  | { granted: true; remaining: number; resetsOn: string | null }
  | { granted: false; reason: 'NO_BENEFIT' | 'USED_UP'; resetsOn: string | null };

/** GET /v1/membership/status (C-16b + lapse modal). */
export type MembershipStatusView =
  | { status: 'NOT_AVAILABLE' }
  | {
      status: 'ACTIVE';
      programVersion: number;
      tier: {
        code: string;
        name: string;
        rank: number;
        state: 'ACTIVE' | 'GRACE';
        since: string | null;
        validUntil: string | null;
        graceUntil: string | null;
        benefits: BenefitView[];
      };
      nextTier: {
        code: string;
        name: string;
        thresholdPaise: number;
        shortfallPaise: number;
        progressBp: number;
        benefits: BenefitView[];
      } | null;
      spend: { settledPaise: number; pendingPaise: number; windowMonths: number };
      usage: { status: 'ACTIVE'; items: UsageItem[] };
      lapseWarning: {
        show: boolean;
        daysLeft: number;
        expiresOn: string;
        retainShortfallPaise: number;
        validityMonths: number;
        fallbackTier: string;
        benefitsAtRisk: BenefitView[];
        remindAt: string | null;
      } | null;
      referralRewardPoints: number | null;
    };
