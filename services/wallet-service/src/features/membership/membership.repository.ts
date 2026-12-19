import type { SlaRow } from '@farmx/common/metrics';
import { sumCounts, toCounts } from '@farmx/common/stats';
import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, toPage, withPrismaErrors } from '@farmx/database';
import type {
  MembershipAccount,
  MembershipBenefit,
  MembershipBenefitUse,
  MembershipOrderFact,
  MembershipProgramVersion,
  MembershipRun,
  MembershipTier,
  MembershipTierChange,
  Prisma,
} from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { BenefitType, FactInput } from './membership.rules.js';
import type { AccountsFilter, TierInput } from './membership.types.js';

export type AccountRow = MembershipAccount;
export type ChangeRow = MembershipTierChange;
export type FactRow = MembershipOrderFact;
export type RunRow = MembershipRun;
export type RunKind = 'BACKFILL' | 'VERSION_SWITCH';
export type ProgramRow = MembershipProgramVersion & {
  tiers: (MembershipTier & { benefits: MembershipBenefit[] })[];
};

const ACCOUNT_LIST_SELECT = {
  id: true,
  userId: true,
  tierCode: true,
  status: true,
  tierSince: true,
  validUntil: true,
  graceUntil: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;
export type AccountListRow = Prisma.MembershipAccountGetPayload<{
  select: typeof ACCOUNT_LIST_SELECT;
}>;

const PROGRAM_INCLUDE = {
  tiers: { orderBy: { rank: 'asc' }, include: { benefits: { orderBy: { sortOrder: 'asc' } } } },
} as const;

const tierCreate = (tiers: readonly TierInput[]) => ({
  create: tiers.map((t) => ({
    code: t.code,
    name: t.name,
    rank: t.rank,
    thresholdPaise: BigInt(t.thresholdPaise),
    benefits: {
      create: t.benefits.map((b, i) => ({
        type: b.type,
        label: b.label,
        lapseLabel: b.lapseLabel ?? null,
        percentBp: b.percentBp ?? null,
        amountPaise: b.amountPaise == null ? null : BigInt(b.amountPaise),
        quantity: b.quantity ?? null,
        period: b.period ?? 'NONE',
        minOrderPaise: b.minOrderPaise == null ? null : BigInt(b.minOrderPaise),
        hoursEarly: b.hoursEarly ?? null,
        deliveryMode: b.deliveryMode ?? null,
        maxWeightGrams: b.maxWeightGrams ?? null,
        maxDistanceKm: b.maxDistanceKm ?? null,
        coldPercentBp: b.coldPercentBp ?? null,
        afterQuotaPercentBp: b.afterQuotaPercentBp ?? null,
        sortOrder: i,
      })),
    },
  })),
});

/**
 * Only place that touches `membership_*`. Lock order: the membership account (`lockAccount`) first;
 * a program version row only in the admin publish / edit path (never with an account lock).
 */
export class MembershipRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** D-76 #74: programme drafts (entered = drafted, decided = published, or discarded: terminal, so updatedAt). */
  programSlaRows(gte: Date, lt: Date): Promise<SlaRow[]> {
    return withPrismaErrors(
      () => this.db.$queryRaw<SlaRow[]>`
      SELECT "createdAt" AS "enteredAt",
        CASE WHEN "status" = 'DRAFT' THEN NULL ELSE COALESCE("publishedAt", "updatedAt") END AS "decidedAt"
      FROM "membership_program_versions"
      WHERE "status" = 'DRAFT' OR ("createdAt" >= ${gte} AND "createdAt" < ${lt})`,
    );
  }

  // ── Program versions ──

  /** Latest PUBLISHED version in force at `at`, and when the next published one takes over. */
  async active(
    at: Date,
    tx?: Tx,
  ): Promise<{ program: ProgramRow | null; nextSwitch: Date | null }> {
    const c = tx ?? this.db;
    const [program, next] = await Promise.all([
      c.membershipProgramVersion.findFirst({
        where: { status: 'PUBLISHED', effectiveFrom: { lte: at } },
        orderBy: { effectiveFrom: 'desc' },
        include: PROGRAM_INCLUDE,
      }),
      c.membershipProgramVersion.findFirst({
        where: { status: 'PUBLISHED', effectiveFrom: { gt: at } },
        orderBy: { effectiveFrom: 'asc' },
        select: { effectiveFrom: true },
      }),
    ]);
    return { program, nextSwitch: next?.effectiveFrom ?? null };
  }

  versions(status?: ProgramRow['status']): Promise<Omit<ProgramRow, 'tiers'>[]> {
    return this.db.membershipProgramVersion.findMany({
      ...(status === undefined ? {} : { where: { status } }),
      orderBy: { versionNo: 'desc' },
      take: 100,
    });
  }

  version(id: string, tx?: Tx): Promise<ProgramRow | null> {
    return (tx ?? this.db).membershipProgramVersion.findUnique({
      where: { id },
      include: PROGRAM_INCLUDE,
    });
  }

  async lockVersion(tx: Tx, id: string): Promise<ProgramRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "membership_program_versions" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.version(id, tx);
  }

  /** Codes of the newest published version (a new version must keep them all). */
  async lastPublishedCodes(tx: Tx): Promise<string[]> {
    const v = await tx.membershipProgramVersion.findFirst({
      where: { status: 'PUBLISHED' },
      orderBy: { versionNo: 'desc' },
      select: { tiers: { select: { code: true } } },
    });
    return v?.tiers.map((t) => t.code) ?? [];
  }

  /** New DRAFT (the partial unique index allows one). Serialised by an advisory lock on numbering. */
  async createDraft(
    tx: Tx,
    data: Omit<Prisma.MembershipProgramVersionUncheckedCreateInput, 'versionNo' | 'tiers'>,
    tiers: readonly TierInput[],
  ): Promise<ProgramRow> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('membership_program_versions'))`;
    const last = await tx.membershipProgramVersion.aggregate({ _max: { versionNo: true } });
    return tx.membershipProgramVersion.create({
      data: { ...data, versionNo: (last._max.versionNo ?? 0) + 1, tiers: tierCreate(tiers) },
      include: PROGRAM_INCLUDE,
    });
  }

  /** Replace a DRAFT's rules + tiers (benefits first: FK Restrict). Caller holds the row lock. */
  async replaceDraft(
    tx: Tx,
    id: string,
    data: Prisma.MembershipProgramVersionUncheckedUpdateInput,
    tiers: readonly TierInput[],
  ): Promise<ProgramRow> {
    const ids = (
      await tx.membershipTier.findMany({ where: { versionId: id }, select: { id: true } })
    ).map((t) => t.id);
    await tx.membershipBenefit.deleteMany({ where: { tierId: { in: ids } } });
    await tx.membershipTier.deleteMany({ where: { versionId: id } });
    return tx.membershipProgramVersion.update({
      where: { id },
      data: { ...data, version: { increment: 1 }, tiers: tierCreate(tiers) },
      include: PROGRAM_INCLUDE,
    });
  }

  async setVersionStatus(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.MembershipProgramVersionUncheckedUpdateInput,
  ): Promise<boolean> {
    const r = await tx.membershipProgramVersion.updateMany({
      where: { id, version, status: 'DRAFT' },
      data: { ...data, version: { increment: 1 } },
    });
    return r.count === 1;
  }

  // ── Benefit uses (D-72) ──

  /**
   * Serialises one user's benefit uses (count + insert). An advisory lock, not the account row: a
   * base-tier user has no account row, and tier changes never touch the uses.
   */
  async lockBenefitUser(tx: Tx, userId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mbu:${userId}`}, 0))`;
  }

  useByRef(tx: Tx, type: BenefitType, refId: string): Promise<MembershipBenefitUse | null> {
    return tx.membershipBenefitUse.findUnique({ where: { type_refId: { type, refId } } });
  }

  countActiveUses(
    userId: string,
    type: BenefitType,
    periodKey: string,
    tx?: Tx,
    exceptRefId?: string,
  ): Promise<number> {
    return (tx ?? this.db).membershipBenefitUse.count({
      where: {
        userId,
        type,
        periodKey,
        status: 'ACTIVE',
        ...(exceptRefId === undefined ? {} : { refId: { not: exceptRefId } }),
      },
    });
  }

  async insertUse(
    tx: Tx,
    data: { userId: string; type: BenefitType; refId: string; periodKey: string },
  ): Promise<void> {
    await tx.membershipBenefitUse.create({ data });
  }

  async reactivateUse(tx: Tx, id: string, periodKey: string): Promise<void> {
    await tx.membershipBenefitUse.update({
      where: { id },
      data: { status: 'ACTIVE', periodKey, releasedAt: null, verifiedAt: null },
    });
  }

  /** ACTIVE → RELEASED (conditional; an unknown or already released refId changes nothing). */
  async releaseUse(type: BenefitType, refId: string, at: Date, tx?: Tx): Promise<boolean> {
    const r = await (tx ?? this.db).membershipBenefitUse.updateMany({
      where: { type, refId, status: 'ACTIVE' },
      data: { status: 'RELEASED', releasedAt: at },
    });
    return r.count === 1;
  }

  /** D-80 orphan job: delivery uses (re)taken before `before` whose order was not seen yet. */
  unverifiedDeliveryUses(before: Date, limit: number): Promise<{ refId: string }[]> {
    return this.db.membershipBenefitUse.findMany({
      where: {
        type: 'FREE_FREIGHT',
        status: 'ACTIVE',
        verifiedAt: null,
        updatedAt: { lt: before },
      },
      orderBy: { updatedAt: 'asc' },
      take: limit,
      select: { refId: true },
    });
  }

  async verifyDeliveryUses(refIds: readonly string[], at: Date): Promise<void> {
    if (refIds.length === 0) return;
    await this.db.membershipBenefitUse.updateMany({
      where: { type: 'FREE_FREIGHT', refId: { in: [...refIds] } },
      data: { verifiedAt: at },
    });
  }

  // ── Accounts ──

  accountOf(userId: string, tx?: Tx): Promise<AccountRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).membershipAccount.findUnique({ where: { userId } }),
    );
  }

  async lockAccount(tx: Tx, userId: string): Promise<AccountRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "membership_accounts" WHERE "userId" = ${userId}::uuid FOR UPDATE`;
    return tx.membershipAccount.findUnique({ where: { userId } });
  }

  /** Insert-once (a concurrent creator wins; the caller re-locks). */
  async createAccount(tx: Tx, data: Prisma.MembershipAccountCreateManyInput): Promise<void> {
    await tx.membershipAccount.createMany({ data: [data], skipDuplicates: true });
  }

  /** Conditional transition: only from `from` statuses at the read version. */
  async updateAccount(
    tx: Tx,
    id: string,
    version: number,
    from: readonly ('ACTIVE' | 'GRACE')[],
    data: Prisma.MembershipAccountUpdateManyMutationInput,
  ): Promise<boolean> {
    const r = await tx.membershipAccount.updateMany({
      where: { id, version, status: { in: [...from] } },
      data: { ...data, version: { increment: 1 } },
    });
    return r.count === 1;
  }

  insertChange(tx: Tx, data: Prisma.MembershipTierChangeCreateManyInput): Promise<unknown> {
    return tx.membershipTierChange.create({ data });
  }

  /** JOINED (key join:<userId>): true only for the transaction that wrote it. */
  async insertChangeOnce(
    tx: Tx,
    data: Prisma.MembershipTierChangeCreateManyInput,
  ): Promise<boolean> {
    const r = await tx.membershipTierChange.createMany({ data: [data], skipDuplicates: true });
    return r.count === 1;
  }

  lastChange(tx: Tx, userId: string): Promise<ChangeRow | null> {
    return tx.membershipTierChange.findFirst({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  }

  /** Newest first in index order: PK, (tierCode, id) or (status, id); listed columns only. */
  async accounts(f: AccountsFilter): Promise<Paginated<AccountListRow>> {
    const rows = await this.db.membershipAccount.findMany({
      where: {
        ...(f.tierCode === undefined ? {} : { tierCode: f.tierCode }),
        ...(f.status === undefined ? {} : { status: f.status }),
      },
      select: ACCOUNT_LIST_SELECT,
      orderBy: { id: 'desc' },
      ...cursorArgs(f),
    });
    return toPage(rows, f.limit);
  }

  changes(userId: string, limit: number): Promise<ChangeRow[]> {
    return this.db.membershipTierChange.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
  }

  /** Deadlines reached: ACTIVE past validUntil, GRACE past graceUntil (keyset on userId). */
  dueForReview(
    now: Date,
    afterUserId: string | null,
    limit: number,
  ): Promise<{ userId: string }[]> {
    return this.db.membershipAccount.findMany({
      where: {
        OR: [
          { status: 'ACTIVE', validUntil: { lte: now } },
          { status: 'GRACE', graceUntil: { lte: now } },
        ],
        ...(afterUserId === null ? {} : { userId: { gt: afterUserId } }),
      },
      orderBy: { userId: 'asc' },
      take: limit,
      select: { userId: true },
    });
  }

  /** Accounts whose deadline falls in (now, until] and whose notice for it is not sent yet. */
  noticeCandidates(now: Date, until: Date, afterId: string | null, limit: number) {
    return this.db.membershipAccount.findMany({
      where: {
        OR: [
          { status: 'ACTIVE', validUntil: { gt: now, lte: until } },
          { status: 'GRACE', graceUntil: { gt: now, lte: until } },
        ],
        ...(afterId === null ? {} : { id: { gt: afterId } }),
      },
      orderBy: { id: 'asc' },
      take: limit,
    });
  }

  dueReminders(now: Date, limit: number): Promise<AccountRow[]> {
    return this.db.membershipAccount.findMany({
      where: { remindSentAt: null, remindAt: { lte: now } },
      orderBy: { remindAt: 'asc' },
      take: limit,
    });
  }

  /** Mark one notice per deadline (R5): true only for the caller that set it. */
  async claimNotice(tx: Tx, id: string, deadline: Date): Promise<boolean> {
    const n = await tx.$executeRaw`
      UPDATE "membership_accounts" SET "lapseNoticeFor" = ${deadline}, "updatedAt" = now()
       WHERE "id" = ${id}::uuid AND "lapseNoticeFor" IS DISTINCT FROM ${deadline}`;
    return n === 1;
  }

  async claimReminder(tx: Tx, id: string): Promise<boolean> {
    const n = await tx.$executeRaw`
      UPDATE "membership_accounts" SET "remindSentAt" = now(), "updatedAt" = now()
       WHERE "id" = ${id}::uuid AND "remindSentAt" IS NULL AND "remindAt" IS NOT NULL`;
    return n === 1;
  }

  /** Set a reminder unless one is already pending for this deadline (R6). */
  async setReminder(tx: Tx, id: string, deadline: Date, at: Date): Promise<boolean> {
    const n = await tx.$executeRaw`
      UPDATE "membership_accounts"
         SET "remindFor" = ${deadline}, "remindAt" = ${at}, "remindSentAt" = NULL, "updatedAt" = now()
       WHERE "id" = ${id}::uuid
         AND NOT ("remindFor" IS NOT DISTINCT FROM ${deadline} AND "remindSentAt" IS NULL
                  AND "remindAt" IS NOT NULL)`;
    return n === 1;
  }

  /**
   * Accounts per tier / status (index-only on (tierCode, status); one row per owner) and facts not
   * evaluated yet (partial index). No count of all facts: that table grows with every order.
   */
  async stats() {
    // shortcut: reads every account (~15–30 ms at 50k members, measured 2026-12-08); past ~200k
    // members keep per-tier counters or cache this answer for a minute.
    const [groups, unevaluated] = await Promise.all([
      this.db.membershipAccount.groupBy({ by: ['tierCode', 'status'], _count: { _all: true } }),
      this.db.membershipOrderFact.count({ where: { evaluatedAt: null } }),
    ]);
    const accounts = groups.map((r) => ({
      tierCode: r.tierCode,
      status: r.status,
      count: r._count._all,
    }));
    return {
      total: sumCounts(accounts),
      byTier: toCounts(accounts.map((a) => ({ key: a.tierCode, count: a.count }))),
      byStatus: toCounts(accounts.map((a) => ({ key: a.status, count: a.count }))),
      accounts,
      unevaluatedFacts: unevaluated,
    };
  }

  // ── Facts + refunds ──

  /** Insert-once (event or backfill). True when this call inserted it. */
  async insertFact(tx: Tx, data: Prisma.MembershipOrderFactCreateManyInput): Promise<boolean> {
    const r = await tx.membershipOrderFact.createMany({ data: [data], skipDuplicates: true });
    return r.count === 1;
  }

  async insertFacts(tx: Tx, data: Prisma.MembershipOrderFactCreateManyInput[]): Promise<number> {
    if (data.length === 0) return 0;
    return (await tx.membershipOrderFact.createMany({ data, skipDuplicates: true })).count;
  }

  async insertRefunds(
    tx: Tx,
    data: Prisma.MembershipOrderRefundCreateManyInput[],
  ): Promise<number> {
    if (data.length === 0) return 0;
    return (await tx.membershipOrderRefund.createMany({ data, skipDuplicates: true })).count;
  }

  async refundsOf(tx: Tx, orderId: string): Promise<bigint> {
    const r = await tx.membershipOrderRefund.aggregate({
      where: { orderId },
      _sum: { amountPaise: true },
    });
    return r._sum.amountPaise ?? 0n;
  }

  /** One fact with Σ refunds (counted needs both). */
  async factOf(tx: Tx | undefined, orderId: string): Promise<(FactRow & FactInput) | null> {
    const c = tx ?? this.db;
    const fact = await c.membershipOrderFact.findUnique({ where: { orderId } });
    if (fact === null) return null;
    const r = await c.membershipOrderRefund.aggregate({
      where: { orderId },
      _sum: { amountPaise: true },
    });
    return { ...fact, refundsPaise: r._sum.amountPaise ?? 0n };
  }

  /** A user's facts delivered after `from`, each with Σ refunds: one round trip. */
  factsOf(userId: string, from: Date, tx?: Tx): Promise<FactInput[]> {
    return (tx ?? this.db).$queryRaw<FactInput[]>`
      SELECT f."deliveredAt", f."settlesAt", f."netPaidPaise", f."refundedAtDeliveryPaise",
             COALESCE((SELECT SUM(r."amountPaise") FROM "membership_order_refunds" r
                        WHERE r."orderId" = f."orderId"), 0)::bigint AS "refundsPaise"
        FROM "membership_order_facts" f
       WHERE f."userId" = ${userId}::uuid AND f."deliveredAt" > ${from}`;
  }

  /** Users with settled facts not evaluated yet (partial index on settlesAt). */
  async unevaluatedUsers(now: Date, limit: number): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ userId: string }[]>`
      SELECT DISTINCT "userId" FROM (
        SELECT "userId" FROM "membership_order_facts"
         WHERE "evaluatedAt" IS NULL AND "settlesAt" <= ${now}
         ORDER BY "settlesAt" LIMIT ${limit * 5}) x
       LIMIT ${limit}`;
    return rows.map((r) => r.userId);
  }

  async markEvaluated(tx: Tx, userId: string, now: Date): Promise<void> {
    await tx.$executeRaw`
      UPDATE "membership_order_facts" SET "evaluatedAt" = ${now}
       WHERE "userId" = ${userId}::uuid AND "evaluatedAt" IS NULL AND "settlesAt" <= ${now}`;
  }

  /** Every owner with spend (keyset on userId): the version-switch sweep. */
  async factUsers(afterUserId: string | null, limit: number): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ userId: string }[]>`
      SELECT DISTINCT "userId" FROM "membership_order_facts"
       WHERE ${afterUserId}::uuid IS NULL OR "userId" > ${afterUserId}::uuid
       ORDER BY "userId" LIMIT ${limit}`;
    return rows.map((r) => r.userId);
  }

  // ── Runs (backfill, version switch) ──

  runOf(kind: RunKind, scope: string, tx?: Tx): Promise<RunRow | null> {
    return (tx ?? this.db).membershipRun.findUnique({ where: { kind_scope: { kind, scope } } });
  }

  /** Insert-once; true only for the creator (a concurrent creator waits, then gets false). */
  async createRun(
    tx: Tx,
    kind: RunKind,
    scope: string,
    startedBy: string | null,
  ): Promise<boolean> {
    const r = await tx.membershipRun.createMany({
      data: [{ kind, scope, startedBy }],
      skipDuplicates: true,
    });
    return r.count === 1;
  }

  async lockRun(tx: Tx, kind: RunKind, scope: string): Promise<RunRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "membership_runs" WHERE "kind" = ${kind}::"MembershipRunKind" AND "scope" = ${scope} FOR UPDATE`;
    return this.runOf(kind, scope, tx);
  }

  /** Advance a run only from the cursor the caller read (two workers never double-step). */
  async stepRun(
    tx: Tx,
    id: string,
    cursor: string | null,
    data: Prisma.MembershipRunUpdateManyMutationInput,
  ): Promise<boolean> {
    const r = await tx.membershipRun.updateMany({
      where: { id, status: 'RUNNING', cursor },
      data,
    });
    return r.count === 1;
  }

  async setRun(
    tx: Tx,
    id: string,
    data: Prisma.MembershipRunUpdateManyMutationInput,
  ): Promise<void> {
    await tx.membershipRun.updateMany({ where: { id }, data });
  }
}
