import { AppError, ErrorCode, InternalError, NotFoundError } from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import type { Tx } from '@farmx/database';
import { type OrderDeliveredV1, type RefundProcessedV1, WALLET_EVENTS } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { emitWalletEvent } from '../../adapters/events.js';
import type { Actor } from '../audit/index.js';
import { benefitView } from './membership.programs.js';
import {
  type AccountState,
  type BenefitRule,
  type ChangeKind,
  type FactInput,
  WINDOW_MONTHS,
  addDays,
  addMonthsIST,
  benefitsAtRisk,
  changeKey,
  counted,
  daysLeftIST,
  deadlineOf,
  decide,
  heldTier,
  istDay,
  joinKey,
  qualifiedTier,
  retainShortfall,
  spendInWindow,
} from './membership.rules.js';
import type {
  AccountListRow,
  AccountRow,
  AccountsFilter,
  ChangeRow,
  MembershipStatusView,
  ProgramRow,
  RunRow,
} from './membership.types.js';

/** A delivered order as the referral rules need it (counted = net paid after every refund). */
export interface OrderFact {
  orderId: string;
  userId: string;
  placedAt: Date;
  deliveredAt: Date;
  settlesAt: Date;
  counted: bigint;
}

type Deps = Pick<
  Cradle,
  | 'membershipRepository'
  | 'membershipProgramsService'
  | 'membershipBenefitsService'
  | 'runInTransaction'
  | 'settingsService'
  | 'auditService'
  | 'loyaltyClient'
  | 'logger'
>;

const BATCH = 100;
const MAX_BATCHES = 20;
const BACKFILL_MONTHS = 14;
const STALE_RUN_MS = 2 * 60_000;

const refuse = (status: number, message: string, reason: string) =>
  new AppError(status === 422 ? ErrorCode.VALIDATION_ERROR : ErrorCode.CONFLICT, message, status, {
    details: { reason },
  });

const max0 = (v: bigint) => (v > 0n ? v : 0n);
const iso = (d: Date | null) => d?.toISOString() ?? null;

const benefitRules = (p: ProgramRow, code: string): BenefitRule[] =>
  p.tiers.find((t) => t.code === code)?.benefits ?? [];

const changeView = (c: ChangeRow) => ({
  id: c.id,
  kind: c.kind,
  fromCode: c.fromCode,
  toCode: c.toCode,
  rollingSpendPaise: Number(c.rollingSpendPaise),
  programVersionId: c.programVersionId,
  validUntil: iso(c.validUntil),
  silent: c.silent,
  createdAt: c.createdAt.toISOString(),
});

const runView = (r: RunRow | null) =>
  r === null
    ? null
    : {
        id: r.id,
        kind: r.kind,
        status: r.status,
        processed: r.processed,
        error: r.error,
        startedBy: r.startedBy,
        startedAt: r.startedAt.toISOString(),
        finishedAt: iso(r.finishedAt),
        updatedAt: r.updatedAt.toISOString(),
      };

/**
 * Membership tiers (D-71 M3). Spend = delivered orders' counted value, from insert-once facts
 * (order.delivered.v1 or the launch backfill) and every refund; a tier is decided by
 * `membership.rules.decide` under the account row lock, with a conditional, versioned UPDATE and an
 * append-only history row keyed `${userId}:v${version}`. Before launch (`membershipLaunched`) every
 * change is silent and customers see NOT_AVAILABLE.
 */
export class MembershipService {
  constructor(private readonly deps: Deps) {}

  // ── Events (wallet-service.loyalty inbox transaction) ──

  /** order.delivered.v1 → one insert-once fact. Missing inputs fall back safely (plan §16). */
  async recordDeliveredInTx(tx: Tx, d: OrderDeliveredV1): Promise<void> {
    const deliveredAt = new Date(d.deliveredAt);
    if (!Number.isInteger(d.netPaidPaise) || Number.isNaN(deliveredAt.getTime())) {
      this.deps.logger.warn({ orderId: d.orderId }, 'order.delivered.v1 without amounts: no fact');
      return;
    }
    const repo = this.deps.membershipRepository;
    const s = await this.deps.settingsService.current(tx);
    const placedAt = d.placedAt === undefined ? deliveredAt : new Date(d.placedAt);
    await repo.insertFact(tx, {
      orderId: d.orderId,
      userId: d.userId,
      orderNo: d.orderNo.slice(0, 30),
      placedAt,
      deliveredAt,
      netPaidPaise: max0(BigInt(d.netPaidPaise)),
      // Absent (older producer) → the refunds seen so far are the ones inside netPaid.
      refundedAtDeliveryPaise:
        d.refundedPaise === undefined
          ? await repo.refundsOf(tx, d.orderId)
          : BigInt(d.refundedPaise),
      settlesAt: addDays(deliveredAt, s.pointsHoldDays),
      source: 'EVENT',
    });
  }

  /** payment.refund_processed.v1 → insert-once refund row (before or after delivery: R2/R3). */
  async recordRefundInTx(tx: Tx, d: RefundProcessedV1, at: Date): Promise<void> {
    if (!Number.isInteger(d.amountPaise) || d.amountPaise <= 0) return;
    await this.deps.membershipRepository.insertRefunds(tx, [
      {
        refundId: d.refundId,
        orderId: d.orderId,
        amountPaise: BigInt(d.amountPaise),
        processedAt: at,
      },
    ]);
  }

  /** user.deleted.v1 → CLOSED (terminal, silent). Facts stay (insert-once). */
  async closeInTx(tx: Tx, userId: string, correlationId: string): Promise<void> {
    const repo = this.deps.membershipRepository;
    const a = await repo.lockAccount(tx, userId);
    if (a === null || a.status === 'CLOSED') return;
    const last = await repo.lastChange(tx, userId);
    if (!(await repo.updateAccount(tx, a.id, a.version, [a.status], { status: 'CLOSED' })))
      throw new InternalError('membership close lost its lock');
    await this.writeChange(tx, a, {
      kind: 'CLOSED',
      toCode: a.tierCode,
      spend: 0n,
      programVersionId: last?.programVersionId ?? null,
      validUntil: null,
      silent: true,
      correlationId,
    });
  }

  /** One order's fact with its counted value (referrals read it in the same loyalty transaction). */
  async factInTx(tx: Tx, orderId: string): Promise<OrderFact | null> {
    const f = await this.deps.membershipRepository.factOf(tx, orderId);
    return f === null
      ? null
      : {
          orderId: f.orderId,
          userId: f.userId,
          placedAt: f.placedAt,
          deliveredAt: f.deliveredAt,
          settlesAt: f.settlesAt,
          counted: counted(f),
        };
  }

  // ── Engine ──

  /** Evaluate one owner in its own transaction (jobs, tests). */
  evaluateUser(userId: string, now = new Date()): Promise<ChangeKind | 'WAIT' | null> {
    return this.deps.runInTransaction(async (tx) => {
      const program = await this.deps.membershipProgramsService.active(tx);
      return program === null ? null : this.evaluateInTx(tx, userId, program, now);
    });
  }

  /**
   * JOIN (first settled fact), then at most one decision (plan §7) under the account lock. The
   * program is read once by the caller (R15); facts are re-read inside this transaction.
   */
  private async evaluateInTx(
    tx: Tx,
    userId: string,
    program: ProgramRow,
    now: Date,
  ): Promise<ChangeKind | 'WAIT' | null> {
    const repo = this.deps.membershipRepository;
    const s = await this.deps.settingsService.current(tx);
    const silent = !s.membershipLaunched;
    let account = await repo.lockAccount(tx, userId);
    if (account?.status === 'CLOSED') return null;
    const d = account === null ? null : deadlineOf(account);
    const from = addMonthsIST(d !== null && d < now ? d : now, -WINDOW_MONTHS);
    const facts = await repo.factsOf(userId, from, tx);
    let result: ChangeKind | 'WAIT' | null = null;

    if (account === null) {
      if (!facts.some((f) => f.settlesAt <= now)) return null;
      const base = program.tiers[0];
      if (base === undefined) throw new InternalError('membership program without tiers');
      await repo.createAccount(tx, {
        userId,
        tierCode: base.code,
        status: 'ACTIVE',
        tierSince: now,
      });
      account = await repo.lockAccount(tx, userId);
      if (account === null) throw new InternalError('membership account vanished');
      if (
        await repo.insertChangeOnce(
          tx,
          this.changeRow(
            account,
            'JOINED',
            base.code,
            0n,
            program.id,
            null,
            silent,
            joinKey(userId),
          ),
        )
      )
        await this.emitChange(
          tx,
          userId,
          'JOINED',
          null,
          base.code,
          null,
          silent,
          `membership:${userId}`,
          joinKey(userId),
        );
      result = 'JOINED';
    }

    const decision = decide(account, program, facts, now, s.pointsHoldDays);
    if (decision?.kind === 'WAIT') return 'WAIT'; // facts stay unevaluated: re-checked next tick
    if (decision !== null) {
      const moved = decision.toCode !== account.tierCode;
      const ok = await repo.updateAccount(
        tx,
        account.id,
        account.version,
        [account.status as 'ACTIVE' | 'GRACE'],
        {
          tierCode: decision.toCode,
          status: decision.status,
          validUntil: decision.validUntil,
          graceUntil: decision.graceUntil,
          ...(moved ? { tierSince: now } : {}),
        },
      );
      if (!ok) throw new InternalError('membership transition lost its lock');
      await this.writeChange(tx, account, {
        kind: decision.kind,
        toCode: decision.toCode,
        spend: decision.spend,
        programVersionId: program.id,
        validUntil: decision.validUntil,
        silent,
        correlationId: `membership:${userId}`,
      });
      result = decision.kind;
    }
    await repo.markEvaluated(tx, userId, now);
    return result;
  }

  private changeRow(
    a: AccountRow,
    kind: ChangeKind,
    toCode: string,
    spend: bigint,
    programVersionId: string,
    validUntil: Date | null,
    silent: boolean,
    key: string,
  ) {
    return {
      userId: a.userId,
      kind,
      fromCode: kind === 'JOINED' ? null : a.tierCode,
      toCode,
      rollingSpendPaise: spend,
      programVersionId,
      validUntil,
      silent,
      idempotencyKey: key,
    };
  }

  private async writeChange(
    tx: Tx,
    a: AccountRow,
    c: {
      kind: ChangeKind;
      toCode: string;
      spend: bigint;
      programVersionId: string | null;
      validUntil: Date | null;
      silent: boolean;
      correlationId: string;
    },
  ): Promise<void> {
    if (c.programVersionId === null) throw new InternalError('membership change without a program');
    await this.deps.membershipRepository.insertChange(
      tx,
      this.changeRow(
        a,
        c.kind,
        c.toCode,
        c.spend,
        c.programVersionId,
        c.validUntil,
        c.silent,
        changeKey(a.userId, a.version),
      ),
    );
    await this.emitChange(
      tx,
      a.userId,
      c.kind,
      a.tierCode,
      c.toCode,
      c.validUntil,
      c.silent,
      c.correlationId,
      changeKey(a.userId, a.version),
    );
  }

  private emitChange(
    tx: Tx,
    userId: string,
    kind: ChangeKind,
    fromTier: string | null,
    toTier: string,
    validUntil: Date | null,
    silent: boolean,
    correlationId: string,
    key: string,
  ) {
    return emitWalletEvent(
      tx,
      WALLET_EVENTS.membershipTierChanged,
      { userId, kind, fromTier, toTier, validUntil: iso(validUntil), silent, changeKey: key },
      correlationId,
    );
  }

  // ── Jobs ──

  /** membership-evaluate: version switch sweep, newly settled facts, a stalled backfill. */
  async evaluateDue(now = new Date()): Promise<{ evaluated: number }> {
    const program = await this.deps.membershipProgramsService.active();
    if (program === null) return { evaluated: 0 };
    let evaluated = await this.versionSwitch(program, now);
    for (let i = 0; i < MAX_BATCHES; i += 1) {
      const users = await this.deps.membershipRepository.unevaluatedUsers(now, BATCH);
      for (const userId of users) {
        await this.deps.runInTransaction((tx) => this.evaluateInTx(tx, userId, program, now));
        evaluated += 1;
      }
      if (users.length < BATCH) break;
    }
    const run = await this.deps.membershipRepository.runOf('BACKFILL', '-');
    if (run?.status === 'RUNNING' && now.getTime() - run.updatedAt.getTime() > STALE_RUN_MS)
      await this.runBackfill();
    return { evaluated };
  }

  /** Once per published version: re-evaluate every owner with spend (resumable cursor). */
  private async versionSwitch(program: ProgramRow, now: Date): Promise<number> {
    const repo = this.deps.membershipRepository;
    let run = await repo.runOf('VERSION_SWITCH', program.id);
    if (run?.status === 'DONE') return 0;
    if (run === null) {
      await this.deps.runInTransaction((tx) =>
        repo.createRun(tx, 'VERSION_SWITCH', program.id, null),
      );
      run = await repo.runOf('VERSION_SWITCH', program.id);
    }
    let n = 0;
    while (run?.status === 'RUNNING') {
      const users = await repo.factUsers(run.cursor, BATCH);
      for (const userId of users)
        await this.deps.runInTransaction((tx) => this.evaluateInTx(tx, userId, program, now));
      n += users.length;
      const cursor = run.cursor;
      const runId = run.id;
      const done = users.length < BATCH;
      await this.deps.runInTransaction((tx) =>
        repo.stepRun(tx, runId, cursor, {
          cursor: users.at(-1) ?? cursor,
          processed: { increment: users.length },
          ...(done ? { status: 'DONE', finishedAt: new Date() } : {}),
        }),
      );
      run = await repo.runOf('VERSION_SWITCH', program.id);
    }
    return n;
  }

  /** membership-review: deadlines reached (renew / WAIT / grace / downgrade). */
  async reviewDue(now = new Date()): Promise<{ reviewed: number }> {
    const program = await this.deps.membershipProgramsService.active();
    if (program === null) return { reviewed: 0 };
    let after: string | null = null;
    let reviewed = 0;
    for (let i = 0; i < MAX_BATCHES; i += 1) {
      const due = await this.deps.membershipRepository.dueForReview(now, after, BATCH);
      for (const { userId } of due) {
        await this.deps.runInTransaction((tx) => this.evaluateInTx(tx, userId, program, now));
        reviewed += 1;
      }
      after = due.at(-1)?.userId ?? null;
      if (due.length < BATCH) break;
    }
    return { reviewed };
  }

  /** membership-notice (09:00 IST): one lapse notice per deadline (R5). Launched only. */
  async noticeDue(now = new Date()): Promise<{ noticed: number }> {
    const s = await this.deps.settingsService.current();
    const program = await this.deps.membershipProgramsService.active();
    if (!s.membershipLaunched || program === null) return { noticed: 0 };
    const until = addDays(now, program.lapseNoticeDays + 1);
    let after: string | null = null;
    let noticed = 0;
    for (let i = 0; i < MAX_BATCHES; i += 1) {
      const rows = await this.deps.membershipRepository.noticeCandidates(now, until, after, BATCH);
      for (const a of rows) if (await this.warn(a, program, now, 'NOTICE')) noticed += 1;
      after = rows.at(-1)?.id ?? null;
      if (rows.length < BATCH) break;
    }
    return { noticed };
  }

  /** membership-remind: "Remind me in 3 days" that are due (R6). Launched only. */
  async remindDue(now = new Date()): Promise<{ reminded: number }> {
    const s = await this.deps.settingsService.current();
    const program = await this.deps.membershipProgramsService.active();
    if (!s.membershipLaunched || program === null) return { reminded: 0 };
    let reminded = 0;
    for (const a of await this.deps.membershipRepository.dueReminders(now, BATCH))
      if (await this.warn(a, program, now, 'REMINDER')) reminded += 1;
    return { reminded };
  }

  /** Emit one lapse warning when the deadline is still the one warned about and money is short. */
  private async warn(a: AccountRow, program: ProgramRow, now: Date, reason: 'NOTICE' | 'REMINDER') {
    const repo = this.deps.membershipRepository;
    const d = deadlineOf(a);
    const facts =
      d === null
        ? []
        : await repo.factsOf(a.userId, addMonthsIST(d < now ? d : now, -WINDOW_MONTHS));
    const r = retainShortfall(a, program, facts, now);
    const current =
      r !== null && r.shortfall > 0n && daysLeftIST(r.deadline, now) <= program.lapseNoticeDays;
    const relevant =
      current && (reason === 'NOTICE' || a.remindFor?.getTime() === r.deadline.getTime());
    return this.deps.runInTransaction(async (tx) => {
      const claimed =
        reason === 'NOTICE'
          ? relevant && (await repo.claimNotice(tx, a.id, (r as { deadline: Date }).deadline))
          : (await repo.claimReminder(tx, a.id)) && relevant;
      if (!claimed || r === null) return false;
      await emitWalletEvent(
        tx,
        WALLET_EVENTS.membershipLapseWarning,
        {
          userId: a.userId,
          tierCode: a.tierCode,
          expiresOn: istDay(r.deadline),
          retainShortfallPaise: Number(r.shortfall),
          reason,
        },
        `membership:${a.userId}`,
      );
      return true;
    });
  }

  // ── Backfill (D8) ──

  async startBackfill(actor: Actor & { userId: string }, reason: string) {
    const repo = this.deps.membershipRepository;
    const run = await this.deps.runInTransaction(async (tx) => {
      // Insert first: of N concurrent starts exactly one creates the run (R19).
      const created = await repo.createRun(tx, 'BACKFILL', '-', actor.userId);
      const existing = created ? null : await repo.lockRun(tx, 'BACKFILL', '-');
      if (existing?.status === 'DONE')
        throw refuse(409, 'The backfill already finished', 'BACKFILL_DONE');
      if (existing?.status === 'RUNNING')
        throw refuse(409, 'The backfill is running', 'BACKFILL_RUNNING');
      if (existing !== null) await repo.setRun(tx, existing.id, { status: 'RUNNING', error: null });
      const now = await repo.lockRun(tx, 'BACKFILL', '-');
      await this.deps.auditService.record(tx, actor, {
        action: existing === null ? 'membership.backfill.start' : 'membership.backfill.resume',
        targetType: 'membership_run',
        targetId: now?.id ?? '-',
        before: existing === null ? null : { status: existing.status },
        after: { status: 'RUNNING' },
        reason,
      });
      return now;
    });
    return runView(run);
  }

  async backfillStatus() {
    return runView(await this.deps.membershipRepository.runOf('BACKFILL', '-'));
  }

  /**
   * Page order-service (outside any transaction), then insert the page's facts + refunds and move
   * the cursor in ONE transaction, only from the cursor read (two workers never double-step, R19).
   * The evaluate job turns the new facts into silent tier changes.
   */
  async runBackfill(): Promise<{ pages: number }> {
    const repo = this.deps.membershipRepository;
    let pages = 0;
    for (;;) {
      const run = await repo.runOf('BACKFILL', '-');
      if (run?.status !== 'RUNNING') return { pages };
      let page: Awaited<ReturnType<Deps['loyaltyClient']['loyaltyFacts']>>;
      try {
        page = await this.deps.loyaltyClient.loyaltyFacts(
          addMonthsIST(run.startedAt, -BACKFILL_MONTHS),
          run.cursor,
        );
      } catch (err) {
        await this.deps.runInTransaction((tx) =>
          repo.setRun(tx, run.id, { error: (err as Error).message.slice(0, 500) }),
        );
        throw err;
      }
      const s = await this.deps.settingsService.current();
      const moved = await this.deps.runInTransaction(async (tx) => {
        const done = page.nextCursor === null;
        if (
          !(await repo.stepRun(tx, run.id, run.cursor, {
            cursor: page.nextCursor ?? run.cursor,
            processed: { increment: page.facts.length },
            error: null,
            ...(done ? { status: 'DONE', finishedAt: new Date() } : {}),
          }))
        )
          return false;
        await repo.insertFacts(
          tx,
          page.facts.map((f) => {
            const deliveredAt = new Date(f.deliveredAt);
            return {
              orderId: f.orderId,
              userId: f.userId,
              orderNo: f.orderNo.slice(0, 30),
              placedAt: new Date(f.placedAt),
              deliveredAt,
              netPaidPaise: max0(BigInt(f.paidPaise - f.refundedPaise)),
              refundedAtDeliveryPaise: BigInt(f.refundedPaise),
              settlesAt: addDays(deliveredAt, s.pointsHoldDays),
              source: 'BACKFILL' as const,
            };
          }),
        );
        // The reported refund ids are inside refundedPaise; recording them keeps counted exact
        // when the same refund also arrives as an event (R18).
        await repo.insertRefunds(
          tx,
          page.facts.flatMap((f) =>
            f.refunds
              .filter((r) => r.amountPaise > 0)
              .map((r) => ({
                refundId: r.refundId,
                orderId: f.orderId,
                amountPaise: BigInt(r.amountPaise),
                processedAt: new Date(r.at),
              })),
          ),
        );
        return true;
      });
      if (!moved) return { pages };
      pages += 1;
    }
  }

  // ── Customer ──

  async status(userId: string, now = new Date()): Promise<MembershipStatusView> {
    const s = await this.deps.settingsService.current();
    const program = await this.deps.membershipProgramsService.active();
    if (!s.membershipLaunched || program === null) return { status: 'NOT_AVAILABLE' };
    const account = await this.deps.membershipRepository.accountOf(userId);
    if (account?.status === 'CLOSED') return { status: 'NOT_AVAILABLE' };
    const base = program.tiers[0];
    if (base === undefined) return { status: 'NOT_AVAILABLE' };
    const state: AccountState = account ?? {
      tierCode: base.code,
      status: 'ACTIVE',
      validUntil: null,
      graceUntil: null,
    };
    const d = deadlineOf(state);
    const facts = await this.deps.membershipRepository.factsOf(
      userId,
      addMonthsIST(d !== null && d < now ? d : now, -WINDOW_MONTHS),
    );
    const spend = spendInWindow(facts, now, now);
    const held = heldTier(program.tiers, state.tierCode);
    const heldRow = program.tiers.find((t) => t.code === held.code) ?? base;
    const next = program.tiers.find((t) => t.rank === held.rank + 1);
    return {
      status: 'ACTIVE',
      programVersion: program.versionNo,
      tier: {
        code: held.code,
        name: held.name,
        rank: held.rank,
        state: state.status === 'GRACE' ? 'GRACE' : 'ACTIVE',
        since: iso(account?.tierSince ?? null),
        validUntil: iso(state.validUntil),
        graceUntil: iso(state.graceUntil),
        benefits: heldRow.benefits.map(benefitView),
      },
      nextTier:
        next === undefined
          ? null
          : {
              code: next.code,
              name: next.name,
              thresholdPaise: Number(next.thresholdPaise),
              shortfallPaise: Number(max0(next.thresholdPaise - spend.settled)),
              progressBp: Number(
                spend.settled >= next.thresholdPaise
                  ? 10_000n
                  : (spend.settled * 10_000n) / next.thresholdPaise,
              ),
              benefits: next.benefits.map(benefitView),
            },
      spend: {
        settledPaise: Number(spend.settled),
        pendingPaise: Number(spend.pending),
        windowMonths: WINDOW_MONTHS,
      },
      usage: {
        status: 'ACTIVE',
        items: await this.deps.membershipBenefitsService.usage(userId, now),
      },
      lapseWarning: this.lapseOf(state, account, program, facts, now),
      referralRewardPoints: s.referralEnabled ? s.referralRewardPoints : null,
    };
  }

  private lapseOf(
    state: AccountState,
    account: AccountRow | null,
    program: ProgramRow,
    facts: FactInput[],
    now: Date,
  ): Extract<MembershipStatusView, { status: 'ACTIVE' }>['lapseWarning'] {
    const r = retainShortfall(state, program, facts, now);
    if (r === null) return null;
    const w = spendInWindow(facts, r.deadline, now);
    const held = heldTier(program.tiers, state.tierCode);
    const fallback = qualifiedTier(
      program.tiers.filter((t) => t.rank < held.rank),
      w.settled + w.pending,
    );
    const daysLeft = daysLeftIST(r.deadline, now);
    // Same row objects as heldRow.benefits (benefitRules returns them), so CUSTOM rows match exactly.
    const atRisk = new Set<BenefitRule>(
      benefitsAtRisk(benefitRules(program, held.code), benefitRules(program, fallback.code)),
    );
    const heldRow = program.tiers.find((t) => t.code === held.code);
    return {
      show: r.shortfall > 0n && daysLeft <= program.lapseNoticeDays,
      daysLeft,
      expiresOn: istDay(r.deadline),
      retainShortfallPaise: Number(r.shortfall),
      validityMonths: program.validityMonths,
      fallbackTier: fallback.code,
      benefitsAtRisk: (heldRow?.benefits ?? [])
        .filter((b) => atRisk.has(b as BenefitRule))
        .map(benefitView),
      remindAt:
        account?.remindFor?.getTime() === r.deadline.getTime() && account.remindSentAt === null
          ? iso(account.remindAt)
          : null,
    };
  }

  /** "Remind Me in N Days": one pending reminder per deadline (a repeat returns the same one). */
  async remind(userId: string, days: number | undefined): Promise<{ remindAt: string }> {
    const s = await this.deps.settingsService.current();
    if (!s.membershipLaunched) throw refuse(422, 'Membership is not available yet', 'PROGRAM_OFF');
    const view = await this.status(userId);
    const lapse = view.status === 'ACTIVE' ? view.lapseWarning : null;
    if (lapse?.show !== true)
      throw refuse(422, 'Your membership is not about to lapse', 'NO_LAPSE_WARNING');
    const account = await this.deps.membershipRepository.accountOf(userId);
    const d = account === null ? null : deadlineOf(account);
    if (account === null || d === null)
      throw refuse(422, 'Nothing to remind about', 'NO_LAPSE_WARNING');
    const now = Date.now();
    const at = new Date(
      Math.min(now + (days ?? s.membershipRemindDays) * 86_400_000, d.getTime() - 86_400_000),
    );
    if (at.getTime() <= now)
      throw refuse(422, 'Too close to the expiry for a reminder', 'TOO_LATE');
    await this.deps.runInTransaction((tx) =>
      this.deps.membershipRepository.setReminder(tx, account.id, d, at),
    );
    const fresh = await this.deps.membershipRepository.accountOf(userId);
    return { remindAt: (fresh?.remindAt ?? at).toISOString() };
  }

  // ── Admin ──

  async accounts(f: AccountsFilter): Promise<Paginated<AccountListRow>> {
    return this.deps.membershipRepository.accounts(f);
  }

  async account(userId: string, now = new Date()) {
    const repo = this.deps.membershipRepository;
    const account = await repo.accountOf(userId);
    if (account === null) throw new NotFoundError('Membership account');
    const d = deadlineOf(account);
    // Independent reads: one round trip instead of four.
    const [facts, program, usage, changes] = await Promise.all([
      repo.factsOf(userId, addMonthsIST(d !== null && d < now ? d : now, -WINDOW_MONTHS)),
      this.deps.membershipProgramsService.active(),
      this.deps.membershipBenefitsService.usage(userId, now),
      repo.changes(userId, 20),
    ]);
    const spend = spendInWindow(facts, now, now);
    const r = program === null ? null : retainShortfall(account, program, facts, now);
    return {
      account,
      spend: { settledPaise: Number(spend.settled), pendingPaise: Number(spend.pending) },
      retainShortfallPaise: r === null ? null : Number(r.shortfall),
      usage,
      history: changes.map(changeView),
    };
  }

  async stats() {
    const [counts, backfill] = await Promise.all([
      this.deps.membershipRepository.stats(),
      this.backfillStatus(),
    ]);
    return { ...counts, backfill };
  }
}
