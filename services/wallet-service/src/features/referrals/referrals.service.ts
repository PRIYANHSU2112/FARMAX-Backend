import { type StatsRange, istRange, sumCounts, toCounts } from '@farmx/common/stats';
import { type ApprovalSla, approvalSlaOf } from '@farmx/common/metrics';
import {
  AppError,
  ErrorCode,
  InternalError,
  NotFoundError,
  ServiceUnavailableError,
} from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import { type Tx, isUniqueViolation } from '@farmx/database';
import { type OrderDeliveredV1, type RefundProcessedV1, WALLET_EVENTS } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { emitWalletEvent } from '../../adapters/events.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Actor } from '../audit/index.js';
import { type OrderFact, addDays, istMonthStart } from '../membership/index.js';
import type { WalletSettings } from '../settings/index.js';
import type {
  AdminReferralFilter,
  CodeBrief,
  CodeRow,
  ReferralRow,
} from './referrals.repository.js';
import {
  CODE_PATTERN,
  DELETED_MASK,
  MAX_CODE_ATTEMPTS,
  type ReferralFlag,
  type ReferralStatus,
  claimFlags,
  codeName,
  maskName,
  newCode,
  normalizeCode,
  parseHashKeys,
  phoneHash,
  shareText,
} from './referrals.rules.js';

type Deps = Pick<
  Cradle,
  | 'referralsRepository'
  | 'rewardsService'
  | 'membershipService'
  | 'runInTransaction'
  | 'settingsService'
  | 'auditService'
  | 'loyaltyClient'
  | 'config'
  | 'logger'
>;

const BATCH = 100;
const DAY_MS = 86_400_000;
const CHECK_WINDOW_MS = 30 * DAY_MS;

const refuse = (status: number, message: string, reason: string, extra: object = {}) =>
  new AppError(status === 422 ? ErrorCode.VALIDATION_ERROR : ErrorCode.CONFLICT, message, status, {
    details: { reason, ...extra },
  });

const notEligible = (why: string) =>
  refuse(422, 'This account cannot use a referral code', 'NOT_ELIGIBLE', { why });

/** The referee's order counts only from this amount (a 0 setting still needs a paid order). */
const minOrder = (s: WalletSettings) => BigInt(Math.max(1, s.referralMinOrderPaise));

const iso = (d: Date | null) => d?.toISOString() ?? null;

export const referralView = (r: ReferralRow, now = new Date()) => ({
  id: r.id,
  refereeMasked: r.refereeMasked,
  status: r.status,
  claimedAt: r.claimedAt.toISOString(),
  qualifyBy: r.qualifyBy.toISOString(),
  rewardedAt: iso(r.rewardedAt),
  points: r.rewardPoints === null ? null : Number(r.rewardPoints),
  valuePaise: r.rewardValuePaise === null ? null : Number(r.rewardValuePaise),
  matureAt: iso(r.matureAt),
  pointsState:
    r.status === 'REVERSED'
      ? 'REVERSED'
      : r.status === 'REWARDED'
        ? (r.matureAt?.getTime() ?? 0) > now.getTime()
          ? 'PENDING'
          : 'AVAILABLE'
        : null,
});

export const adminReferralView = (r: ReferralRow, code: CodeBrief | undefined) => ({
  ...referralView(r),
  referrerUserId: r.referrerUserId,
  refereeUserId: r.refereeUserId,
  codeId: r.codeId,
  code: code?.code ?? null,
  codeStatus: code?.status ?? null,
  flags: r.flags,
  qualifyingOrderId: r.qualifyingOrderId,
  decidedBy: r.decidedBy,
  decisionReason: r.decisionReason,
  decidedAt: iso(r.decidedAt),
  closedAt: iso(r.closedAt),
  version: r.version,
  createdAt: r.createdAt.toISOString(),
});

/**
 * Refer & Earn (D-71 M4). One immutable code per owner (lazy); a referee is attached once ever
 * (unique refereeUserId + a phone HMAC that survives account deletion). The referee's first
 * delivered order placed after the claim, inside the qualify window and above the minimum, gives
 * the referrer a REFERRAL points lot that stays PENDING until that order's return hold ends — so a
 * refund before then claws it back and nothing can be cashed out first. Flags / the monthly cap
 * send it to ON_HOLD for a person. Off (NOT_AVAILABLE / PROGRAM_OFF) until `referralEnabled`.
 */
export class ReferralsService {
  constructor(private readonly deps: Deps) {}

  // ── Customer ──

  async me(userId: string, now = new Date()) {
    const s = await this.deps.settingsService.current();
    if (!s.referralEnabled) return { status: 'NOT_AVAILABLE' as const };
    const repo = this.deps.referralsRepository;
    const [code, stats, mine] = await Promise.all([
      repo.codeOf(userId).then((c) => c ?? this.issueCode(userId)),
      repo.statsOf(userId, now),
      repo.ofReferee(userId),
    ]);
    const base = this.deps.config.REFERRAL_SHARE_BASE_URL;
    const url = base === undefined ? null : `${base.replace(/\/$/, '')}/${code.code}`;
    return {
      status: 'ACTIVE' as const,
      code: code.code,
      codeStatus: code.status,
      shareText: shareText(s.referralShareText, code.code, url),
      shareUrl: url,
      reward: {
        points: s.referralRewardPoints,
        valuePaise: s.referralRewardPoints * s.pointValuePaise,
        usableAfterDays: s.pointsHoldDays,
      },
      refereeOffer: { status: 'NOT_AVAILABLE' as const },
      stats,
      claimed:
        mine === null ? null : { status: mine.status, claimedAt: mine.claimedAt.toISOString() },
    };
  }

  /** FARMX-<NAME>-<NNN>, insert-once per owner (R8): a lost race re-reads the winner's code. */
  private async issueCode(userId: string): Promise<CodeRow> {
    const contact = await this.deps.loyaltyClient.contact(userId);
    const name = codeName(contact?.fullName ?? null);
    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt += 1) {
      try {
        return await this.deps.referralsRepository.insertCode({
          id: uuidv7(),
          userId,
          code: newCode(name, attempt),
        });
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        const existing = await this.deps.referralsRepository.codeOf(userId);
        if (existing !== null) return existing;
      }
    }
    throw new InternalError('could not allocate a referral code');
  }

  async list(userId: string, q: { cursor?: string; limit: number }) {
    const page = await this.deps.referralsRepository.listOf(userId, q);
    const now = new Date();
    return { ...page, items: page.items.map((r) => referralView(r, now)) };
  }

  /**
   * Attach this (new) customer to a referrer's code. Every check that needs another service runs
   * BEFORE the transaction (503 when one is down); the insert is guarded by unique refereeUserId
   * and the code's FOR SHARE lock. Same Idempotency-Key + body replays; another body → 422.
   */
  async claim(userId: string, key: string, hash: string, rawCode: string) {
    const s = await this.deps.settingsService.current();
    if (!s.referralEnabled) throw refuse(422, 'Refer & Earn is not available yet', 'PROGRAM_OFF');
    const repo = this.deps.referralsRepository;
    const replay = await this.replay(userId, key, hash);
    if (replay !== null) return replay;

    const codeText = normalizeCode(rawCode);
    const code = CODE_PATTERN.test(codeText) ? await repo.codeByCode(codeText) : null;
    if (code === null) throw refuse(422, 'This referral code does not exist', 'INVALID_CODE');
    if (code.status !== 'ACTIVE')
      throw refuse(422, 'This referral code is no longer active', 'CODE_DISABLED');
    if (code.userId === userId) throw refuse(422, 'You cannot use your own code', 'SELF_REFERRAL');
    if (await repo.isCycle(userId, code.userId))
      throw refuse(422, 'You referred this farmer: codes cannot go both ways', 'CYCLE');

    const keys = parseHashKeys(this.deps.config.REFERRAL_HASH_KEYS);
    const current = keys[0];
    if (current === undefined)
      throw new ServiceUnavailableError('Referrals are not configured (REFERRAL_HASH_KEYS)');
    const c = this.deps.loyaltyClient;
    const [history, myRisk, contact, theirRisk, myId, theirId] = await Promise.all([
      c.orderHistory(userId),
      c.risk(userId),
      c.contact(userId),
      c.risk(code.userId),
      c.ownerIdentity(userId),
      c.ownerIdentity(code.userId),
    ]);
    if (myRisk === null || contact === null) throw notEligible('USER_UNKNOWN');
    if (history.openOrPastOrders > 0) throw notEligible('HAS_ORDERS');
    if (Date.now() - new Date(myRisk.createdAt).getTime() > s.referralClaimWindowDays * DAY_MS)
      throw notEligible('ACCOUNT_TOO_OLD');
    const phone = contact.phone;
    if (phone === null) throw notEligible('NO_PHONE');
    const hashes = keys.map((k) => phoneHash(k.key, phone));
    if (await repo.phoneUsed(hashes)) throw notEligible('PHONE_REUSED');
    const flags = claimFlags(
      { deviceHashes: myRisk.deviceHashes, ...myId },
      { deviceHashes: theirRisk?.deviceHashes ?? [], ...theirId },
    );

    try {
      const row = await this.deps.runInTransaction(async (tx) => {
        const locked = await repo.shareLockCode(tx, code.id);
        if (locked?.status !== 'ACTIVE')
          throw refuse(422, 'This referral code is no longer active', 'CODE_DISABLED');
        const now = new Date();
        const r = await repo.insert(tx, {
          id: uuidv7(),
          referrerUserId: code.userId,
          refereeUserId: userId,
          refereePhoneHash: phoneHash(current.key, phone),
          phoneHashKid: current.kid,
          codeId: code.id,
          flags,
          refereeMasked: maskName(contact.fullName),
          claimKey: key,
          claimHash: hash,
          claimedAt: now,
          qualifyBy: addDays(now, s.referralQualifyWindowDays),
        });
        await this.emit(tx, r, null, 'ATTACHED');
        return r;
      });
      return referralView(row);
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const again = await this.replay(userId, key, hash);
      if (again !== null) return again;
      throw err;
    }
  }

  /** The caller's existing referral: a replay of the same claim, or 422. */
  private async replay(userId: string, key: string, hash: string) {
    const existing = await this.deps.referralsRepository.ofReferee(userId);
    if (existing === null) return null;
    if (existing.claimKey !== key)
      throw refuse(422, 'You have already used a referral code', 'ALREADY_REFERRED');
    if (existing.claimHash !== hash)
      throw refuse(422, 'Idempotency-Key reused with another body', 'IDEMPOTENCY_KEY_REUSED');
    return referralView(existing);
  }

  // ── Events (wallet-service.loyalty, after the membership step) ──

  /** The referee's order was delivered: reward, hold or keep waiting (plan §7). */
  async onDeliveredInTx(tx: Tx, d: OrderDeliveredV1, correlationId: string): Promise<void> {
    const repo = this.deps.referralsRepository;
    const ref = await repo.lockByReferee(tx, d.userId);
    if (ref?.status !== 'ATTACHED') return;
    const fact = await this.deps.membershipService.factInTx(tx, d.orderId);
    if (fact === null) return;
    const s = await this.deps.settingsService.current(tx);
    if (fact.placedAt < ref.claimedAt) return; // R20: ordered before the claim
    if (fact.deliveredAt > ref.qualifyBy) return;
    if (fact.counted < minOrder(s)) return;
    // Cap counted under the referrer's points lock: two referees of one referrer serialise (R13).
    await this.deps.rewardsService.lockAccountInTx(tx, ref.referrerUserId);
    const granted = await repo.monthCount(tx, ref.referrerUserId, istMonthStart(new Date()));
    const flags: ReferralFlag[] = [
      ...ref.flags,
      ...(granted >= s.referralMonthlyCap ? (['MONTHLY_CAP'] as const) : []),
    ];
    if (flags.length > 0) {
      if (
        !(await repo.transition(tx, ref.id, ref.version, ['ATTACHED'], {
          status: 'ON_HOLD',
          flags,
          heldAt: new Date(),
          qualifyingOrderId: fact.orderId,
        }))
      )
        throw new InternalError('referral hold lost its lock');
      await this.emit(tx, ref, 'ATTACHED', 'ON_HOLD');
      return;
    }
    await this.reward(tx, ref, fact, s, 'ATTACHED', correlationId, {});
  }

  /** A refund took the qualifying order under the minimum: reject a hold, claw back a PENDING reward. */
  async onRefundInTx(tx: Tx, d: RefundProcessedV1, correlationId: string): Promise<void> {
    const fact = await this.deps.membershipService.factInTx(tx, d.orderId);
    if (fact === null) return;
    const repo = this.deps.referralsRepository;
    const ref = await repo.lockByReferee(tx, fact.userId);
    if (ref?.qualifyingOrderId !== d.orderId) return;
    const s = await this.deps.settingsService.current(tx);
    if (fact.counted >= minOrder(s)) return;
    const now = new Date();
    if (ref.status === 'ON_HOLD') {
      await repo.transition(tx, ref.id, ref.version, ['ON_HOLD'], {
        status: 'REJECTED',
        decisionReason: 'ORDER_REFUNDED',
        decidedAt: now,
        closedAt: now,
      });
      await this.emit(tx, ref, 'ON_HOLD', 'REJECTED');
      return;
    }
    if (ref.status !== 'REWARDED') return;
    const reversed = await this.deps.rewardsService.reverseReferralInTx(tx, {
      referralId: ref.id,
      userId: ref.referrerUserId,
      correlationId,
    });
    if (!reversed) return; // matured: the points are the referrer's
    await repo.transition(tx, ref.id, ref.version, ['REWARDED'], {
      status: 'REVERSED',
      decisionReason: 'ORDER_REFUNDED',
      closedAt: now,
    });
    await this.emit(tx, ref, 'REWARDED', 'REVERSED');
  }

  /** user.deleted.v1: cancel open referrals on either side, mask the referee, disable their code. */
  async onUserDeletedInTx(tx: Tx, userId: string): Promise<void> {
    const repo = this.deps.referralsRepository;
    const asReferee = await repo.lockByReferee(tx, userId);
    if (asReferee !== null) {
      await repo.maskReferee(tx, asReferee.id, DELETED_MASK);
      await this.cancel(tx, asReferee.id, 'USER_DELETED');
    }
    const code = await repo.lockCodeOf(tx, userId);
    if (code !== null)
      await repo.disableCode(tx, code.id, { disabledReason: 'USER_DELETED', disabledBy: null });
    for (const { id } of await repo.openIds(tx, { referrerUserId: userId }))
      await this.cancel(tx, id, 'USER_DELETED');
  }

  private async cancel(tx: Tx, id: string, reason: string): Promise<void> {
    const repo = this.deps.referralsRepository;
    const r = await repo.lockById(tx, id);
    if (r === null || (r.status !== 'ATTACHED' && r.status !== 'ON_HOLD')) return;
    const now = new Date();
    if (
      await repo.transition(tx, r.id, r.version, ['ATTACHED', 'ON_HOLD'], {
        status: 'CANCELLED',
        decisionReason: reason,
        closedAt: now,
      })
    )
      await this.emit(tx, r, r.status, 'CANCELLED');
  }

  /** REFERRAL lot PENDING until the order's settlesAt, then REWARDED (one transaction). */
  private async reward(
    tx: Tx,
    ref: ReferralRow,
    fact: OrderFact,
    s: WalletSettings,
    from: 'ATTACHED' | 'ON_HOLD',
    correlationId: string,
    decision: { decidedBy?: string; decisionReason?: string },
  ): Promise<void> {
    const points = BigInt(s.referralRewardPoints);
    await this.deps.rewardsService.grantReferralInTx(tx, {
      referralId: ref.id,
      userId: ref.referrerUserId,
      points,
      availableAt: fact.settlesAt,
      subtitle: ref.refereeMasked,
      correlationId,
    });
    const now = new Date();
    if (
      !(await this.deps.referralsRepository.transition(tx, ref.id, ref.version, [from], {
        status: 'REWARDED',
        qualifyingOrderId: fact.orderId,
        rewardPoints: points,
        rewardValuePaise: points * BigInt(s.pointValuePaise),
        rewardedAt: now,
        matureAt: fact.settlesAt,
        ...(decision.decidedBy === undefined
          ? {}
          : {
              decidedBy: decision.decidedBy,
              decisionReason: decision.decisionReason ?? null,
              decidedAt: now,
            }),
      }))
    )
      throw new InternalError('referral reward lost its lock');
    await this.emit(
      tx,
      ref,
      from,
      'REWARDED',
      points,
      fact.settlesAt,
      points * BigInt(s.pointValuePaise),
    );
  }

  private emit(
    tx: Tx,
    r: ReferralRow,
    from: ReferralStatus | null,
    to: ReferralStatus,
    points: bigint | null = null,
    matureAt: Date | null = null,
    valuePaise: bigint | null = null,
  ) {
    return emitWalletEvent(
      tx,
      WALLET_EVENTS.referralStatusChanged,
      {
        referralId: r.id,
        referrerUserId: r.referrerUserId,
        refereeUserId: r.refereeUserId,
        from,
        to,
        points: points === null ? null : Number(points),
        valuePaise: valuePaise === null ? null : Number(valuePaise),
        matureAt: iso(matureAt),
      },
      `referral:${r.id}`,
    );
  }

  // ── Jobs ──

  /** referral-expire (02:00 IST): ATTACHED past qualifyBy → EXPIRED. */
  async expireDue(now = new Date()): Promise<{ expired: number }> {
    let expired = 0;
    for (const r of await this.deps.referralsRepository.dueToExpire(now, BATCH * 10)) {
      const done = await this.deps.runInTransaction(async (tx) => {
        const ok = await this.deps.referralsRepository.transition(
          tx,
          r.id,
          r.version,
          ['ATTACHED'],
          {
            status: 'EXPIRED',
            closedAt: now,
          },
        );
        if (ok) await this.emit(tx, r, 'ATTACHED', 'EXPIRED');
        return ok;
      });
      if (done) expired += 1;
    }
    return { expired };
  }

  /** Ledger check: every REWARDED / REVERSED referral has its REFERRAL journal with the same points. */
  async mismatches() {
    const rows = await this.deps.referralsRepository.rewardedSince(
      new Date(Date.now() - CHECK_WINDOW_MS),
      2_000,
    );
    const journals = await this.deps.rewardsService.pointsByKeys(
      rows.map((r) => `referral:${r.id}`),
    );
    return rows
      .filter((r) => journals.get(`referral:${r.id}`) !== r.rewardPoints)
      .map((r) => ({
        checkType: 'REFERRAL_REWARD',
        refId: r.id,
        userId: r.referrerUserId,
        expected: String(r.rewardPoints),
        actual: String(journals.get(`referral:${r.id}`) ?? 'missing'),
      }));
  }

  // ── Admin ──

  /** D-76 #74: referrals on hold waiting for a decision (one working day). */
  holdSla(range: StatsRange): Promise<ApprovalSla> {
    return approvalSlaOf(
      range,
      (gte, lt) => this.deps.referralsRepository.holdSlaRows(gte, lt),
      this.deps.config.SLA_HOLIDAYS,
    );
  }

  async adminList(
    f: AdminReferralFilter,
  ): Promise<Paginated<ReturnType<typeof adminReferralView>>> {
    const repo = this.deps.referralsRepository;
    const page = await repo.adminList(f);
    const codes = new Map(
      (await repo.codesOf(page.items.map((r) => r.codeId))).map((c) => [c.id, c]),
    );
    return { ...page, items: page.items.map((r) => adminReferralView(r, codes.get(r.codeId))) };
  }

  async adminGet(id: string) {
    const r = await this.deps.referralsRepository.byId(id);
    if (r === null) throw new NotFoundError('Referral');
    return this.adminViewOf(r);
  }

  /** Referrals claimed on India days `from` … `to`; reward totals of REWARDED ones only. */
  async adminStats(range: StatsRange) {
    const rows = await this.deps.referralsRepository.adminStats(istRange(range));
    const counts = rows.map((r) => ({ key: r.status, count: r._count._all }));
    const rewarded = rows.find((r) => r.status === 'REWARDED');
    return {
      from: range.from,
      to: range.to,
      total: sumCounts(counts),
      byStatus: toCounts(counts),
      rewardedPoints: Number(rewarded?._sum.rewardPoints ?? 0n),
      rewardedValuePaise: Number(rewarded?._sum.rewardValuePaise ?? 0n),
    };
  }

  private async adminViewOf(r: ReferralRow, tx?: Tx) {
    const [code] = await this.deps.referralsRepository.codesOf([r.codeId], tx);
    return adminReferralView(r, code);
  }

  /** ON_HOLD → REWARDED by a person, only while the order still counts (R10). */
  async approve(actor: Actor & { userId: string }, id: string, reason: string) {
    return this.deps.runInTransaction(async (tx) => {
      const repo = this.deps.referralsRepository;
      const r = await repo.lockById(tx, id);
      if (r === null) throw new NotFoundError('Referral');
      if (r.status !== 'ON_HOLD') throw refuse(409, `The referral is ${r.status}`, 'NOT_ON_HOLD');
      const fact =
        r.qualifyingOrderId === null
          ? null
          : await this.deps.membershipService.factInTx(tx, r.qualifyingOrderId);
      const s = await this.deps.settingsService.current(tx);
      if (fact === null || fact.counted < minOrder(s))
        throw refuse(409, 'The qualifying order no longer counts', 'ORDER_REFUNDED');
      await this.deps.rewardsService.lockAccountInTx(tx, r.referrerUserId);
      await this.reward(tx, r, fact, s, 'ON_HOLD', `referral:${r.id}`, {
        decidedBy: actor.userId,
        decisionReason: reason,
      });
      await this.audit(
        tx,
        actor,
        'referral.approve',
        id,
        { status: r.status },
        { status: 'REWARDED' },
        reason,
      );
      return this.adminViewOf(await this.mustLock(tx, id), tx);
    });
  }

  async reject(actor: Actor & { userId: string }, id: string, reason: string) {
    return this.deps.runInTransaction(async (tx) => {
      const repo = this.deps.referralsRepository;
      const r = await repo.lockById(tx, id);
      if (r === null) throw new NotFoundError('Referral');
      if (r.status !== 'ATTACHED' && r.status !== 'ON_HOLD')
        throw refuse(409, `The referral is ${r.status}`, 'NOT_OPEN');
      const now = new Date();
      await repo.transition(tx, r.id, r.version, ['ATTACHED', 'ON_HOLD'], {
        status: 'REJECTED',
        decidedBy: actor.userId,
        decisionReason: reason,
        decidedAt: now,
        closedAt: now,
      });
      await this.emit(tx, r, r.status, 'REJECTED');
      await this.audit(
        tx,
        actor,
        'referral.reject',
        id,
        { status: r.status },
        { status: 'REJECTED' },
        reason,
      );
      return this.adminViewOf(await this.mustLock(tx, id), tx);
    });
  }

  /** Disable a code (fraud): its open referrals are CANCELLED; new claims → CODE_DISABLED. */
  async disableCode(actor: Actor & { userId: string }, rawCode: string, reason: string) {
    return this.deps.runInTransaction(async (tx) => {
      const repo = this.deps.referralsRepository;
      const code = await repo.lockCode(tx, normalizeCode(rawCode));
      if (code === null) throw new NotFoundError('Referral code');
      if (code.status !== 'ACTIVE')
        throw refuse(409, 'The code is already disabled', 'ALREADY_DISABLED');
      await repo.disableCode(tx, code.id, { disabledReason: reason, disabledBy: actor.userId });
      const open = await repo.openIds(tx, { codeId: code.id });
      for (const { id } of open) await this.cancel(tx, id, 'CODE_DISABLED');
      await this.audit(
        tx,
        actor,
        'referral.code.disable',
        code.id,
        { status: 'ACTIVE' },
        { status: 'DISABLED', cancelled: open.length },
        reason,
      );
      return { code: code.code, status: 'DISABLED' as const, cancelled: open.length };
    });
  }

  private async mustLock(tx: Tx, id: string): Promise<ReferralRow> {
    const r = await this.deps.referralsRepository.lockById(tx, id);
    if (r === null) throw new NotFoundError('Referral');
    return r;
  }

  private audit(
    tx: Tx,
    actor: Actor,
    action: string,
    targetId: string,
    before: object,
    after: object,
    reason: string,
  ) {
    return this.deps.auditService.record(tx, actor, {
      action,
      targetType: action.startsWith('referral.code') ? 'referral_code' : 'referral',
      targetId,
      before,
      after,
      reason,
    });
  }
}
