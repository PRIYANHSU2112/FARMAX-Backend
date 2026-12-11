import { withPrismaErrors } from '@farmx/database';
import type { SlaRow } from '@farmx/common/metrics';
import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, toPage } from '@farmx/database';
import type { Prisma, Referral, ReferralCode } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { ReferralStatus } from './referrals.rules.js';

export type CodeRow = ReferralCode;
export type ReferralRow = Referral;

export type CodeBrief = Pick<CodeRow, 'id' | 'code' | 'status'>;

export interface AdminReferralFilter {
  from?: string;
  to?: string;
  status?: ReferralStatus;
  referrerUserId?: string;
  cursor?: string;
  limit: number;
}

/**
 * Only place that touches `referral_*`. Lock order: one referral row (the referee's, or by id),
 * THEN the referrer's points account (rewards feature). A code row is locked FOR SHARE by a claim
 * and FOR UPDATE by a disable, so a claim never slips past a disable.
 */
export class ReferralsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** D-76 #74: referrals on hold (entered = heldAt, decided = approved, rejected or closed). Holds from before heldAt existed are left out.
   * shortcut: the heldAt range scans the table (no index), add one past ~100k referrals. */
  holdSlaRows(gte: Date, lt: Date): Promise<SlaRow[]> {
    return withPrismaErrors(
      () => this.db.$queryRaw<SlaRow[]>`
      SELECT "heldAt" AS "enteredAt",
        CASE WHEN "status" = 'ON_HOLD' THEN NULL
             ELSE COALESCE("decidedAt", "rewardedAt", "closedAt", "updatedAt") END AS "decidedAt"
      FROM "referrals"
      WHERE "heldAt" IS NOT NULL
        AND ("status" = 'ON_HOLD' OR ("heldAt" >= ${gte} AND "heldAt" < ${lt}))`,
    );
  }

  // ── Codes ──

  codeOf(userId: string, tx?: Tx): Promise<CodeRow | null> {
    return (tx ?? this.db).referralCode.findUnique({ where: { userId } });
  }

  codeByCode(code: string): Promise<CodeRow | null> {
    return this.db.referralCode.findUnique({ where: { code } });
  }

  insertCode(data: Prisma.ReferralCodeUncheckedCreateInput): Promise<CodeRow> {
    return this.db.referralCode.create({ data });
  }

  async shareLockCode(tx: Tx, id: string): Promise<CodeRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "referral_codes" WHERE "id" = ${id}::uuid FOR SHARE`;
    return tx.referralCode.findUnique({ where: { id } });
  }

  async lockCode(tx: Tx, code: string): Promise<CodeRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "referral_codes" WHERE "code" = ${code} FOR UPDATE`;
    return tx.referralCode.findUnique({ where: { code } });
  }

  async lockCodeOf(tx: Tx, userId: string): Promise<CodeRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "referral_codes" WHERE "userId" = ${userId}::uuid FOR UPDATE`;
    return tx.referralCode.findUnique({ where: { userId } });
  }

  /** Code text + status for a page of referrals (≤ 100 ids, primary key; no N+1). */
  codesOf(ids: readonly string[], tx?: Tx): Promise<CodeBrief[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).referralCode.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, code: true, status: true },
    });
  }

  async disableCode(
    tx: Tx,
    id: string,
    data: { disabledReason: string; disabledBy: string | null },
  ): Promise<boolean> {
    const r = await tx.referralCode.updateMany({
      where: { id, status: 'ACTIVE' },
      data: { ...data, status: 'DISABLED', disabledAt: new Date() },
    });
    return r.count === 1;
  }

  // ── Referrals ──

  ofReferee(refereeUserId: string, tx?: Tx): Promise<ReferralRow | null> {
    return (tx ?? this.db).referral.findUnique({ where: { refereeUserId } });
  }

  byId(id: string): Promise<ReferralRow | null> {
    return this.db.referral.findUnique({ where: { id } });
  }

  async lockByReferee(tx: Tx, refereeUserId: string): Promise<ReferralRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "referrals" WHERE "refereeUserId" = ${refereeUserId}::uuid FOR UPDATE`;
    return tx.referral.findUnique({ where: { refereeUserId } });
  }

  async lockById(tx: Tx, id: string): Promise<ReferralRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "referrals" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.referral.findUnique({ where: { id } });
  }

  insert(tx: Tx, data: Prisma.ReferralUncheckedCreateInput): Promise<ReferralRow> {
    return tx.referral.create({ data });
  }

  /** Was any of these phone hashes a referee before (re-signup with a freed phone)? */
  async phoneUsed(hashes: readonly string[]): Promise<boolean> {
    return (
      (await this.db.referral.findFirst({
        where: { refereePhoneHash: { in: [...hashes] } },
        select: { id: true },
      })) !== null
    );
  }

  /** A ↔ B: the code owner was referred by the claimant. */
  async isCycle(claimant: string, codeOwner: string): Promise<boolean> {
    const r = await this.db.referral.findUnique({
      where: { refereeUserId: codeOwner },
      select: { referrerUserId: true },
    });
    return r?.referrerUserId === claimant;
  }

  /** Conditional transition: only from `from` at the read version. */
  async transition(
    tx: Tx,
    id: string,
    version: number,
    from: readonly ReferralStatus[],
    data: Prisma.ReferralUpdateManyMutationInput,
  ): Promise<boolean> {
    const r = await tx.referral.updateMany({
      where: { id, version, status: { in: [...from] } },
      data: { ...data, version: { increment: 1 } },
    });
    return r.count === 1;
  }

  /** Rewards granted to a referrer since `since` (counted under their points lock, R13). */
  monthCount(tx: Tx, referrerUserId: string, since: Date): Promise<number> {
    return tx.referral.count({
      where: {
        referrerUserId,
        status: { in: ['REWARDED', 'REVERSED'] },
        rewardedAt: { gte: since },
      },
    });
  }

  /** Refer & Earn card numbers for one referrer (one round trip). */
  async statsOf(referrerUserId: string, now: Date) {
    const [row] = await this.db.$queryRaw<
      { joined: bigint; rewarded: bigint; earned: bigint | null; pending: bigint | null }[]
    >`
      SELECT COUNT(*) FILTER (WHERE "status" NOT IN ('REJECTED', 'CANCELLED', 'EXPIRED'))::bigint AS "joined",
             COUNT(*) FILTER (WHERE "status" = 'REWARDED')::bigint AS "rewarded",
             SUM("rewardValuePaise") FILTER (WHERE "status" = 'REWARDED' AND "matureAt" <= ${now})::bigint AS "earned",
             SUM("rewardValuePaise") FILTER (WHERE "status" = 'REWARDED' AND "matureAt" > ${now})::bigint AS "pending"
        FROM "referrals" WHERE "referrerUserId" = ${referrerUserId}::uuid`;
    return {
      joinedCount: Number(row?.joined ?? 0n),
      rewardedCount: Number(row?.rewarded ?? 0n),
      earnedValuePaise: Number(row?.earned ?? 0n),
      pendingValuePaise: Number(row?.pending ?? 0n),
    };
  }

  async listOf(
    referrerUserId: string,
    q: { cursor?: string; limit: number },
  ): Promise<Paginated<ReferralRow>> {
    const rows = await this.db.referral.findMany({
      where: { referrerUserId },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    });
    return toPage(rows, q.limit);
  }

  /**
   * Newest claims first, in index order: (createdAt, id) alone, (status, createdAt, id) with a
   * status, (referrerUserId, status, createdAt, id) with a referrer.
   */
  async adminList(f: AdminReferralFilter): Promise<Paginated<ReferralRow>> {
    const rows = await this.db.referral.findMany({
      where: {
        ...(f.from === undefined && f.to === undefined
          ? {}
          : {
              createdAt: {
                ...(f.from === undefined ? {} : { gte: new Date(f.from) }),
                ...(f.to === undefined ? {} : { lt: new Date(f.to) }),
              },
            }),
        ...(f.status === undefined ? {} : { status: f.status }),
        ...(f.referrerUserId === undefined ? {} : { referrerUserId: f.referrerUserId }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...cursorArgs(f),
    });
    return toPage(rows, f.limit);
  }

  /** Claims in [gte, lt) by status: one GROUP BY over the (createdAt, id) index. */
  adminStats(createdAt: { gte: Date; lt: Date }) {
    return this.db.referral.groupBy({
      by: ['status'],
      where: { createdAt },
      _count: { _all: true },
      _sum: { rewardPoints: true, rewardValuePaise: true },
    });
  }

  dueToExpire(now: Date, limit: number): Promise<ReferralRow[]> {
    return this.db.referral.findMany({
      where: { status: 'ATTACHED', qualifyBy: { lt: now } },
      orderBy: { qualifyBy: 'asc' },
      take: limit,
    });
  }

  /** Open referrals of a code or a referrer, oldest id first (stable lock order). */
  openIds(tx: Tx, where: { codeId?: string; referrerUserId?: string }): Promise<{ id: string }[]> {
    return tx.referral.findMany({
      where: { ...where, status: { in: ['ATTACHED', 'ON_HOLD'] } },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
  }

  async maskReferee(tx: Tx, id: string, mask: string): Promise<void> {
    await tx.referral.update({ where: { id }, data: { refereeMasked: mask } });
  }

  /** Rewarded / reversed referrals since `since` (ledger check). */
  rewardedSince(since: Date, limit: number): Promise<ReferralRow[]> {
    return this.db.referral.findMany({
      where: { status: { in: ['REWARDED', 'REVERSED'] }, rewardedAt: { gte: since } },
      orderBy: { rewardedAt: 'desc' },
      take: limit,
    });
  }
}
