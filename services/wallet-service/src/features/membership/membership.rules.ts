// Pure membership rules (D-71 plan §5/§7). No I/O: unit-tested directly.

/** Window length of the rolling spend (plan W). */
export const WINDOW_MONTHS = 12;

const IST_MS = (5 * 60 + 30) * 60_000;
const DAY_MS = 86_400_000;

export type MembershipStatusCode = 'ACTIVE' | 'GRACE' | 'CLOSED';
export type ChangeKind =
  'JOINED' | 'UPGRADED' | 'RENEWED' | 'GRACE_STARTED' | 'DOWNGRADED' | 'CLOSED';

/** Account status machine; the DB trigger `membership_account_transition_guard` holds the same pairs. */
export const MEMBERSHIP_TRANSITIONS: Readonly<
  Record<MembershipStatusCode, MembershipStatusCode[]>
> = {
  ACTIVE: ['GRACE', 'CLOSED'],
  GRACE: ['ACTIVE', 'CLOSED'],
  CLOSED: [],
};

// ── IST calendar ──

/** The IST calendar date of an instant as a UTC-midnight Date (y, m, d only). */
const istDate = (at: Date): Date => {
  const s = new Date(at.getTime() + IST_MS);
  return new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate()));
};

/** 23:59:59.999 IST of the instant's IST calendar date. */
export const eodIST = (at: Date): Date => new Date(istDate(at).getTime() + DAY_MS - 1 - IST_MS);

/**
 * `n` calendar months later on the IST calendar, same IST time of day; the day is clamped to the
 * month's end (31 Jan + 1 → 28/29 Feb; 29 Feb + 12 → 28 Feb).
 */
export const addMonthsIST = (at: Date, n: number): Date => {
  const s = new Date(at.getTime() + IST_MS);
  const y = s.getUTCFullYear();
  const m = s.getUTCMonth() + n;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const shifted = Date.UTC(
    y,
    m,
    Math.min(s.getUTCDate(), last),
    s.getUTCHours(),
    s.getUTCMinutes(),
    s.getUTCSeconds(),
    s.getUTCMilliseconds(),
  );
  return new Date(shifted - IST_MS);
};

export const addDays = (at: Date, days: number): Date => new Date(at.getTime() + days * DAY_MS);

/** IST calendar days from `now` to `deadline` (0 = the deadline is today). */
export const daysLeftIST = (deadline: Date, now: Date): number =>
  Math.round((istDate(deadline).getTime() - istDate(now).getTime()) / DAY_MS);

/** "2027-03-31": the IST calendar date (for display and events). */
export const istDay = (at: Date): string => istDate(at).toISOString().slice(0, 10);

/** First instant of the IST calendar month of `at`. */
export const istMonthStart = (at: Date): Date => {
  const s = new Date(at.getTime() + IST_MS);
  return new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), 1) - IST_MS);
};

// ── Spend ──

export interface FactInput {
  deliveredAt: Date;
  settlesAt: Date;
  netPaidPaise: bigint;
  refundedAtDeliveryPaise: bigint;
  /** Σ every refund of the order (before or after delivery). */
  refundsPaise: bigint;
}

const max0 = (v: bigint) => (v > 0n ? v : 0n);

/** counted(o) = max(0, net − max(0, Σrefunds − refundedAtDelivery)): order-independent. */
export const counted = (
  f: Pick<FactInput, 'netPaidPaise' | 'refundedAtDeliveryPaise' | 'refundsPaise'>,
) => max0(f.netPaidPaise - max0(f.refundsPaise - f.refundedAtDeliveryPaise));

export interface Spend {
  settled: bigint;
  pending: bigint;
}

/** Counted spend of orders delivered in (end − 12 months, end]: settled (settlesAt ≤ asOf) / pending. */
export const spendInWindow = (facts: readonly FactInput[], end: Date, asOf: Date): Spend => {
  const start = addMonthsIST(end, -WINDOW_MONTHS).getTime();
  let settled = 0n;
  let pending = 0n;
  for (const f of facts) {
    const t = f.deliveredAt.getTime();
    if (t <= start || t > end.getTime()) continue;
    if (f.settlesAt.getTime() <= asOf.getTime()) settled += counted(f);
    else pending += counted(f);
  }
  return { settled, pending };
};

// ── Program ──

export interface TierRule {
  code: string;
  name: string;
  rank: number;
  thresholdPaise: bigint;
}

export interface ProgramRule {
  validityMonths: number;
  graceDays: number;
  tiers: readonly TierRule[];
}

const baseOf = (tiers: readonly TierRule[]): TierRule => {
  const base = tiers[0];
  if (base === undefined) throw new Error('membership program without tiers');
  return base;
};

/** Highest tier whose threshold `spend` reaches (tiers sorted by rank ascending). */
export const qualifiedTier = (tiers: readonly TierRule[], spend: bigint): TierRule => {
  let best = baseOf(tiers);
  for (const t of tiers) if (t.thresholdPaise <= spend) best = t;
  return best;
};

/** The held tier in this program (a code missing from it counts as the base tier). */
export const heldTier = (tiers: readonly TierRule[], code: string): TierRule =>
  tiers.find((t) => t.code === code) ?? baseOf(tiers);

// ── Decision (plan §7) ──

export interface AccountState {
  tierCode: string;
  status: MembershipStatusCode;
  validUntil: Date | null;
  graceUntil: Date | null;
}

export type Decision =
  | {
      kind: Exclude<ChangeKind, 'JOINED' | 'CLOSED'>;
      toCode: string;
      status: 'ACTIVE' | 'GRACE';
      validUntil: Date | null;
      graceUntil: Date | null;
      spend: bigint;
    }
  | { kind: 'WAIT'; spend: bigint }
  | null;

/** Deadline of a tier above the base: validUntil (ACTIVE) or graceUntil (GRACE). */
export const deadlineOf = (a: AccountState): Date | null =>
  a.status === 'GRACE' ? a.graceUntil : a.status === 'ACTIVE' ? a.validUntil : null;

/**
 * What to do with an account now. Upgrades use the window ending now; a deadline decision (renew,
 * grace, downgrade) and the GRACE requalification use the window ending at the deadline D, so the
 * same numbers decide and show the shortfall. WAIT = enough spend is still in its hold at D and
 * now < D + H (bounded: every order delivered by D settles by D + H).
 */
export const decide = (
  a: AccountState,
  p: ProgramRule,
  facts: readonly FactInput[],
  now: Date,
  holdDays: number,
): Decision => {
  if (a.status === 'CLOSED') return null;
  const held = heldTier(p.tiers, a.tierCode);
  const nowSpend = spendInWindow(facts, now, now).settled;
  const q = qualifiedTier(p.tiers, nowSpend);
  const renewFromToday = () => eodIST(addMonthsIST(now, p.validityMonths));
  if (q.rank > held.rank)
    return {
      kind: 'UPGRADED',
      toCode: q.code,
      status: 'ACTIVE',
      validUntil: renewFromToday(),
      graceUntil: null,
      spend: nowSpend,
    };
  if (held.rank === 0) return null;
  const d = deadlineOf(a);
  if (d === null) return null;
  const w = spendInWindow(facts, d, now);
  const renewed = w.settled >= held.thresholdPaise;
  if (now.getTime() < d.getTime()) {
    // Before the deadline only GRACE can requalify (ACTIVE renews on its anniversary).
    return a.status === 'GRACE' && renewed
      ? {
          kind: 'RENEWED',
          toCode: held.code,
          status: 'ACTIVE',
          validUntil: renewFromToday(),
          graceUntil: null,
          spend: w.settled,
        }
      : null;
  }
  if (renewed)
    return {
      kind: 'RENEWED',
      toCode: held.code,
      status: 'ACTIVE',
      validUntil:
        a.status === 'ACTIVE' ? eodIST(addMonthsIST(d, p.validityMonths)) : renewFromToday(),
      graceUntil: null,
      spend: w.settled,
    };
  if (
    w.settled + w.pending >= held.thresholdPaise &&
    now.getTime() < addDays(d, holdDays).getTime()
  )
    return { kind: 'WAIT', spend: w.settled };
  if (a.status === 'ACTIVE')
    return {
      kind: 'GRACE_STARTED',
      toCode: held.code,
      status: 'GRACE',
      validUntil: a.validUntil,
      graceUntil: eodIST(addDays(d, p.graceDays)),
      spend: w.settled,
    };
  const down = qualifiedTier(p.tiers, w.settled);
  return {
    kind: 'DOWNGRADED',
    toCode: down.code,
    status: 'ACTIVE',
    validUntil: down.rank > 0 ? renewFromToday() : null,
    graceUntil: null,
    spend: w.settled,
  };
};

/** "₹X more" to keep the held tier: threshold − (settled + pending) in the window ending at D. */
export const retainShortfall = (
  a: AccountState,
  p: ProgramRule,
  facts: readonly FactInput[],
  now: Date,
): { deadline: Date; shortfall: bigint } | null => {
  const held = heldTier(p.tiers, a.tierCode);
  const d = deadlineOf(a);
  if (held.rank === 0 || d === null) return null;
  const w = spendInWindow(facts, d, now);
  return { deadline: d, shortfall: max0(held.thresholdPaise - w.settled - w.pending) };
};

/** Tier-history idempotency key: unique per transition (the account version), never date-based. */
export const changeKey = (userId: string, version: number): string => `${userId}:v${version}`;
export const joinKey = (userId: string): string => `join:${userId}`;

// ── Benefits ──

export type BenefitType =
  | 'PRICE_DISCOUNT_PCT'
  | 'FREE_FREIGHT'
  | 'FREE_TELE_CONSULT'
  | 'LAB_CREDIT'
  | 'CLEARANCE_EARLY_ACCESS'
  | 'PRIORITY_FULFILMENT'
  /** D-72: text-only, always LIVE (several per tier). */
  | 'CUSTOM';

export type BenefitPeriod = 'NONE' | 'MONTH' | 'QUARTER' | 'TIER_YEAR';
export type DeliveryMode = 'FREE' | 'PERCENT' | 'FIXED_FEE';

export interface BenefitRule {
  type: BenefitType;
  label: string;
  lapseLabel: string | null;
  percentBp: number | null;
  amountPaise: bigint | null;
  quantity: number | null;
  period: BenefitPeriod;
  minOrderPaise: bigint | null;
  hoursEarly: number | null;
  /** D-80 FREE_FREIGHT: null = FREE. */
  deliveryMode: DeliveryMode | null;
  maxWeightGrams: number | null;
  maxDistanceKm: number | null;
  coldPercentBp: number | null;
  afterQuotaPercentBp: number | null;
}

/**
 * Benefits an owner service applies (D-72): checkout (price %, freight), vet (free consults),
 * warehouse (priority); CUSTOM is text only. The rest stay COMING_SOON until their owner builds them.
 */
export const LIVE_BENEFITS: ReadonlySet<BenefitType> = new Set<BenefitType>([
  'PRICE_DISCOUNT_PCT',
  'FREE_FREIGHT',
  'FREE_TELE_CONSULT',
  'PRIORITY_FULFILMENT',
  'CUSTOM',
]);

/** Benefits counted per period in `membership_benefit_uses`. */
export const QUANTITY_BENEFITS: ReadonlySet<BenefitType> = new Set<BenefitType>([
  'FREE_TELE_CONSULT',
  // D-80: only when the tier sets a quantity (N deliveries per period).
  'FREE_FREIGHT',
]);

/**
 * Allowance bucket of a use at `at`: MONTH = IST calendar month ("2027-01"); QUARTER = IST calendar quarter ("2027-Q1", resets on the 1st
 * of the next quarter); TIER_YEAR = the tier's current validUntil day (an upgrade / renewal moves
 * validUntil, so it starts a fresh allowance — accepted, D-72); NONE = one bucket for ever.
 */
export const periodOf = (
  period: BenefitRule['period'],
  at: Date,
  validUntil: Date | null,
): { key: string; resetsOn: string | null } => {
  if (period === 'MONTH') {
    const day = istDay(at);
    const next = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 1));
    return { key: day.slice(0, 7), resetsOn: next.toISOString().slice(0, 10) };
  }
  if (period === 'QUARTER') {
    const s = new Date(at.getTime() + IST_MS);
    const q = Math.floor(s.getUTCMonth() / 3);
    const next = new Date(Date.UTC(s.getUTCFullYear(), q * 3 + 3, 1));
    return {
      key: `${String(s.getUTCFullYear())}-Q${String(q + 1)}`,
      resetsOn: next.toISOString().slice(0, 10),
    };
  }
  if (period === 'TIER_YEAR' && validUntil !== null) {
    const day = istDay(validUntil);
    return { key: `ty:${day}`, resetsOn: istDay(addDays(validUntil, 1)) };
  }
  return { key: 'all', resetsOn: null };
};

const PERIODS_PER_YEAR = { NONE: 1, MONTH: 12, QUARTER: 4, TIER_YEAR: 1 } as const;
/** Allowance per tier year (a QUARTER one counts four times, a MONTH one twelve). */
const perYear = (b: BenefitRule): number => (b.quantity ?? 0) * PERIODS_PER_YEAR[b.period];

/** A limit of `b` allows everything `a` allows (null = no limit). */
const limitNotWorse = (a: number | null, b: number | null): boolean =>
  b === null || (a !== null && b >= a);

/** Share off the normal fee; a fixed fee is compared by its amount instead. */
const deliveryBp = (b: BenefitRule): number =>
  b.deliveryMode === 'PERCENT' ? (b.percentBp ?? 0) : b.deliveryMode === 'FIXED_FEE' ? 0 : 10_000;

const deliveryNotWorse = (a: BenefitRule, b: BenefitRule): boolean =>
  (b.minOrderPaise === null || (a.minOrderPaise !== null && b.minOrderPaise <= a.minOrderPaise)) &&
  (a.deliveryMode === 'FIXED_FEE' && b.deliveryMode === 'FIXED_FEE'
    ? (b.amountPaise ?? 0n) <= (a.amountPaise ?? 0n)
    : deliveryBp(b) >= (a.deliveryMode === 'FIXED_FEE' ? 10_000 : deliveryBp(a))) &&
  limitNotWorse(a.maxWeightGrams, b.maxWeightGrams) &&
  limitNotWorse(a.maxDistanceKm, b.maxDistanceKm) &&
  (b.coldPercentBp ?? 0) >= (a.coldPercentBp ?? 0) &&
  (b.quantity === null ||
    (a.quantity !== null &&
      perYear(b) >= perYear(a) &&
      (b.afterQuotaPercentBp ?? 0) >= (a.afterQuotaPercentBp ?? 0)));

/** Is `b` (fallback tier) at least as good as `a` (current tier)? Same type only. */
const notWorse = (a: BenefitRule, b: BenefitRule): boolean => {
  switch (a.type) {
    case 'PRICE_DISCOUNT_PCT':
      return (b.percentBp ?? 0) >= (a.percentBp ?? 0);
    case 'FREE_FREIGHT':
      return deliveryNotWorse(a, b);
    case 'FREE_TELE_CONSULT':
      return perYear(b) >= perYear(a);
    case 'LAB_CREDIT':
      return (b.amountPaise ?? 0n) >= (a.amountPaise ?? 0n) && b.period === a.period;
    case 'CLEARANCE_EARLY_ACCESS':
      return (b.hoursEarly ?? 0) >= (a.hoursEarly ?? 0);
    case 'PRIORITY_FULFILMENT':
    case 'CUSTOM':
      return true;
  }
};

/** CUSTOM benefits are told apart by their label; every other type is one per tier. */
const sameBenefit = (a: BenefitRule, b: BenefitRule): boolean =>
  a.type === b.type && (a.type !== 'CUSTOM' || a.label === b.label);

/** Current-tier benefits that the fallback tier lacks or offers less of (lapse modal list). */
export const benefitsAtRisk = (
  current: readonly BenefitRule[],
  fallback: readonly BenefitRule[],
): BenefitRule[] =>
  current.filter((a) => {
    const b = fallback.find((x) => sameBenefit(a, x));
    return b === undefined || !notWorse(a, b);
  });

// ── Program validation (publish) ──

export interface ProgramDraft extends ProgramRule {
  lapseNoticeDays: number;
}

/** Plan §5 publish rules. Returns the problems (empty = publishable). */
export const programProblems = (
  draft: ProgramDraft,
  ctx: { holdDays: number; previousCodes: readonly string[] },
): string[] => {
  const out: string[] = [];
  const tiers = [...draft.tiers].sort((a, b) => a.rank - b.rank);
  if (tiers.length < 2) out.push('at least a base tier and one paid tier are required');
  tiers.forEach((t, i) => {
    if (t.rank !== i) out.push('tier ranks must be 0, 1, 2 … without gaps');
    if (i === 0 && t.thresholdPaise !== 0n) out.push('the base tier (rank 0) has threshold 0');
    const prev = tiers[i - 1];
    if (prev !== undefined && t.thresholdPaise <= prev.thresholdPaise)
      out.push('thresholds must rise strictly with rank');
  });
  const codes = new Set(tiers.map((t) => t.code));
  if (codes.size !== tiers.length) out.push('tier codes must be unique');
  const missing = ctx.previousCodes.filter((c) => !codes.has(c));
  if (missing.length > 0)
    out.push(`tier codes of the previous version must stay (missing: ${missing.join(', ')})`);
  if (draft.graceDays < ctx.holdDays)
    out.push(`graceDays must be at least the points hold (${ctx.holdDays} days)`);
  return [...new Set(out)];
};
