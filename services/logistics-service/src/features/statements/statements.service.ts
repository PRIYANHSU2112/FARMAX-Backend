import {
  AppError,
  ErrorCode,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { FeedPosition } from '@farmx/common/feeds';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import type { DispatchTripAssetsReconciledV1, PayoutStatusChangedV1 } from '@farmx/infra/events';

import { emitLogisticsEvent } from '../../adapters/events.js';
import type { JobsRuntime } from '../../adapters/jobs.js';
import type { PaymentClient } from '../../adapters/payment-client.js';
import type { WarehouseClient } from '../../adapters/warehouse-client.js';
import { type Caller, type Driver, actorOf } from '../../middleware/guards.js';
import { conflict, indiaToday, toDate, ymd } from '../../middleware/http.js';
import { listWhere, requireAt } from '../../middleware/scope.js';
import type { AuditService } from '../audit/index.js';
import type { BankService } from '../bank/index.js';
import type { CustodyService } from '../custody/index.js';
import type { DriversService } from '../drivers/index.js';
import type { ExceptionsService } from '../exceptions/index.js';
import type { RateCardsService } from '../ratecards/index.js';
import type { DriverType, SettingsService } from '../settings/index.js';
import type { ShiftsService } from '../shifts/index.js';
import { type TripViewRow, type TripsService, kmBetween } from '../trips/index.js';
import { PENDING_SYNC, type VisitsService } from '../visits/index.js';
import {
  NO_RATE_CARD,
  type StatementRow,
  type StatementsRepository,
} from './statements.repository.js';
import {
  type Line,
  type TripFacts,
  fyRange,
  priceTrips,
  stopMinutes,
  statementNo,
  tdsDue,
  totals,
} from './statements.rules.js';
import { detailView, summaryView } from './statements.views.js';

interface Deps {
  statementsRepository: StatementsRepository;
  shiftsService: ShiftsService;
  tripsService: TripsService;
  visitsService: VisitsService;
  driversService: DriversService;
  rateCardsService: RateCardsService;
  bankService: BankService;
  custodyService: CustodyService;
  exceptionsService: ExceptionsService;
  settingsService: SettingsService;
  warehouseClient: WarehouseClient;
  paymentClient: PaymentClient;
  auditService: AuditService;
  jobsRuntime: JobsRuntime;
  runInTransaction: RunInTransaction;
  logger: Logger;
}

const VIEW_KEY = 'logistics.statements_view';
const RELEASE_KEY = 'logistics.payout_release';
const SYSTEM = (requestId: string) => ({ userId: null, type: 'SYSTEM' as const, requestId });
/** Stops whose outcome is still being synced or reviewed (the statement waits). */
const UNRESOLVED = new Set<string>([...PENDING_SYNC, 'AWAITING_OVERRIDE']);
const istStart = (date: string) => new Date(`${date}T00:00:00+05:30`);

const invalid = (status: string) => conflict('INVALID_STATE', `The statement is ${status}`);

/** What one build found (settle checks the same facts). */
interface Built {
  statement: StatementRow;
  trips: TripViewRow[];
  unresolvedStops: number;
  openShifts: number;
  missingCard: string[];
}

/** D-84: money leaves only with a second person, Super Admin included (the exception to D-82). */
const samePerson = (message: string) =>
  new ForbiddenError(message, { details: { reason: 'SAME_PERSON' } });

/**
 * Daily earning statements (D-67 §4.3). A statement is built as DRAFT when a shift ends
 * ("Calculating"), rebuilt with late data, and settled by the hourly job once every shift of the
 * day closed ≥ 6 h ago, every stop is resolved and the asset returns are confirmed (or 24 h passed).
 * Settled statements are frozen: finance adjusts (maker ≠ approver), holds, rejects or approves
 * (≤ 100 at once; TDS is final at approval under the driver's row lock). Approved statements are
 * paid by RazorpayX through payment-service, one payout per attempt (`lgx-stmt:{id}:{attempt}`).
 */
export class StatementsService {
  constructor(private readonly deps: Deps) {}

  // ── build ──

  /** After a shift ends (closing) or from the settle job: build / rebuild that day's DRAFT. */
  async build(driverId: string, date: string): Promise<Built | null> {
    const d = this.deps;
    const from = istStart(date);
    const shifts = await d.shiftsService.startedBetween(
      driverId,
      from,
      new Date(from.getTime() + 86_400_000),
    );
    if (shifts.length === 0) return null;
    const now = new Date();
    const ends = shifts.map((s) => s.endedAt ?? now);
    const windowEnd = new Date(Math.max(...ends.map((e) => e.getTime())));
    const [profile, geo, rules] = await Promise.all([
      d.driversService.facts(driverId),
      d.settingsService.get('geo'),
      d.settingsService.get('earnings'),
    ]);
    const trips = (
      await d.tripsService.departedBetween(driverId, shifts[0]?.startedAt ?? from, windowEnd)
    ).filter(
      (t) =>
        t.status !== 'CANCELLED' &&
        t.departedAt !== null &&
        shifts.some(
          (s, i) =>
            t.departedAt !== null &&
            t.departedAt >= s.startedAt &&
            t.departedAt <= (ends[i] ?? now),
        ),
    );
    const visits = await d.visitsService.ofTrips(trips.map((t) => t.tripId));
    const drops = await d.custodyService.acceptedDrops(trips.map((t) => t.tripId));
    const vehicles = new Map(
      (
        await d.driversService.vehicleFacts([
          ...new Set(trips.flatMap((t) => (t.vehicleId === null ? [] : [t.vehicleId]))),
        ])
      ).map((v) => [v.vehicleId, v.refrigerated] as const),
    );
    const facts: TripFacts[] = [];
    for (const t of trips) {
      const [km, manifest, rates] = await Promise.all([
        d.warehouseClient.distance(driverId, t.tripId),
        d.tripsService.manifest(driverId, t.tripId).catch(() => null),
        d.rateCardsService.ratesFor({
          warehouseId: t.warehouseId,
          refrigerated: t.vehicleId === null ? false : (vehicles.get(t.vehicleId) ?? false),
          driverType: profile.driverType,
          date: t.departedAt ?? from,
        }),
      ]);
      const mine = visits.filter((v) => v.tripId === t.tripId);
      facts.push({
        tripId: t.tripId,
        tripNo: t.tripNo,
        gpsKm: km.gpsKm,
        plannedKm: manifest === null ? 0 : plannedKm(manifest, geo.roadFactor),
        largestGapMin: km.largestGapMin,
        delivered: mine.filter((v) => v.status === 'DELIVERED').length,
        failed: mine.filter((v) => v.status === 'FAILED').length,
        drops: drops.get(t.tripId) ?? 0,
        lostAssets: t.lostAssets,
        stopMinutes: mine.flatMap((v) => stopMinutes(v) ?? []),
        rates,
      });
    }
    const closed = shifts.every((s) => s.endOdometerKm !== null);
    const odometerKm = closed
      ? shifts.reduce((n, s) => n + Math.max(0, (s.endOdometerKm ?? 0) - s.startOdometerKm), 0)
      : null;
    const priced = priceTrips(facts, odometerKm, rules);
    const openShifts = shifts.filter((s) => s.status === 'OPEN').length;
    const dateValue = toDate(date);
    await d.statementsRepository.saveDraft(driverId, dateValue, statementNo(driverId, date), {
      warehouseId: profile.warehouseId,
      driverType: profile.driverType,
      shiftIds: shifts.map((s) => s.id),
      tripIds: trips.map((t) => t.tripId),
      stops: facts.reduce((n, f) => n + f.delivered, 0),
      failedStops: facts.reduce((n, f) => n + f.failed, 0),
      drops: facts.reduce((n, f) => n + f.drops, 0),
      gpsKm: priced.gpsKm,
      plannedKm: priced.plannedKm,
      odometerKm,
      paidKm: priced.paidKm,
      kmReview: priced.kmReview,
      kmReviewReasons: priced.kmReviewReasons,
      lines: priced.lines as never,
      grossPaise: priced.grossPaise,
      deductionsPaise: priced.deductionsPaise,
      tdsBasePaise: priced.grossPaise,
      // Estimate while DRAFT (adjustments, carry-in and TDS come at settle / approval).
      payablePaise: Math.max(0, priced.grossPaise + priced.deductionsPaise),
      settleAfter:
        openShifts > 0 ? null : new Date(windowEnd.getTime() + rules.settleHours * 3_600_000),
    });
    const statement = await d.statementsRepository.byDriverDate(driverId, dateValue);
    if (statement === null) return null;
    return {
      statement,
      trips,
      unresolvedStops: visits.filter((v) => UNRESOLVED.has(v.status)).length,
      openShifts,
      missingCard: priced.missingCard,
    };
  }

  /** closing: never fails the end of a shift (the settle job builds what is missing). */
  async buildAfterShift(driverId: string, shiftStartedAt: Date): Promise<void> {
    try {
      await this.build(driverId, indiaToday(shiftStartedAt));
    } catch (err) {
      this.deps.logger.warn({ err, driverId }, 'statement build deferred to the settle job');
    }
  }

  // ── settle (hourly job) ──

  async settleDue(): Promise<{ built: number; settled: number; held: number }> {
    const d = this.deps;
    let built = 0;
    const seen = new Set<string>();
    for (const s of await d.shiftsService.endedSince(new Date(Date.now() - 2 * 86_400_000), 2000)) {
      const date = indiaToday(s.startedAt);
      const key = `${s.driverId}:${date}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if ((await d.statementsRepository.byDriverDate(s.driverId, toDate(date))) !== null) continue;
      try {
        if ((await this.build(s.driverId, date)) !== null) built += 1;
      } catch (err) {
        d.logger.warn({ err, driverId: s.driverId, date }, 'statement build failed');
      }
    }
    let settled = 0;
    let held = 0;
    for (const st of await d.statementsRepository.settleDue(100)) {
      try {
        const r = await this.settle(st);
        if (r === 'SETTLED') settled += 1;
        if (r === 'HELD') held += 1;
      } catch (err) {
        d.logger.warn({ err, statementId: st.id }, 'statement settle failed');
      }
    }
    return { built, settled, held };
  }

  private async settle(st: StatementRow): Promise<'SETTLED' | 'HELD' | 'WAIT'> {
    const d = this.deps;
    const date = ymd(st.date) ?? '';
    const b = await this.build(st.driverId, date);
    if (b === null || b.openShifts > 0 || b.unresolvedStops > 0) return 'WAIT';
    // The job picked it as due (the rebuild recomputes the same window from the shift ends).
    if (st.status === 'DRAFT' && (st.settleAfter === null || st.settleAfter > new Date()))
      return 'WAIT';
    if (b.trips.some((t) => t.status !== 'COMPLETED')) return 'WAIT';
    if (await d.statementsRepository.olderUnsettled(st.driverId, st.date)) return 'WAIT';
    const rules = await d.settingsService.get('earnings');
    let assetsUnconfirmed = false;
    for (const t of b.trips) {
      if (t.assetsReconciledAt !== null) continue;
      const a = await d.warehouseClient.tripAssets(st.driverId, t.tripId);
      if (a.issued + a.returned + a.lost === 0) continue;
      const waitedSince = t.completedAt ?? new Date();
      if (waitedSince.getTime() + rules.assetWaitHours * 3_600_000 > Date.now()) return 'WAIT';
      assetsUnconfirmed = true;
    }
    if (b.missingCard.length > 0) {
      const reason = `${NO_RATE_CARD}: ${b.missingCard.join(', ')}`.slice(0, 300);
      if (b.statement.status === 'ON_HOLD' && b.statement.holdReason === reason) return 'HELD';
      await d.runInTransaction(async (tx) => {
        await d.statementsRepository.update(tx, st.id, {
          status: 'ON_HOLD',
          holdReason: reason,
          heldAt: new Date(),
        });
        await this.emit(tx, { ...b.statement, status: 'ON_HOLD' }, 'settle');
      });
      return 'HELD';
    }
    const tdsRules = await d.settingsService.get('tds');
    const tax = await d.driversService.taxFacts(st.driverId);
    return d.runInTransaction(async (tx) => {
      const cur = await d.statementsRepository.lock(tx, st.id);
      if (cur === null || !(cur.status === 'DRAFT' || cur.status === 'ON_HOLD')) return 'WAIT';
      await d.statementsRepository.claimPending(tx, cur.driverId, cur.id);
      const adjustments = await d.statementsRepository.adjustmentsOf([cur.id], tx);
      const carryInPaise = await d.statementsRepository.carryIn(tx, cur.driverId, cur.date);
      const money = await this.money(
        tx,
        cur,
        adjustments,
        carryInPaise,
        tdsRules[cur.driverType as DriverType],
        tax,
      );
      await d.statementsRepository.update(tx, cur.id, {
        ...money,
        status: 'AWAITING_APPROVAL',
        settledAt: new Date(),
        assetsUnconfirmed,
        holdReason: null,
        heldAt: null,
      });
      await d.auditService.record(tx, SYSTEM('settle'), {
        action: 'statement.settled',
        targetType: 'statement',
        targetId: cur.id,
        warehouseId: cur.warehouseId,
        after: { payablePaise: money.payablePaise, tdsPaise: money.tdsPaise, assetsUnconfirmed },
      });
      await this.emit(tx, { ...cur, ...money, status: 'AWAITING_APPROVAL' }, 'settle');
      return 'SETTLED';
    });
  }

  /** Adjustments, carry-in, TDS (FY totals read now) and the payable of a settled statement. */
  private async money(
    tx: Tx,
    st: StatementRow,
    adjustments: readonly { amountPaise: number }[],
    carryInPaise: number,
    rule: Parameters<typeof tdsDue>[0],
    tax: { panVerified: boolean; exempt: boolean },
  ) {
    const adjustmentsPaise = adjustments.reduce((n, a) => n + a.amountPaise, 0);
    const tdsBasePaise =
      st.grossPaise + adjustments.reduce((n, a) => n + Math.max(0, a.amountPaise), 0);
    const fy = fyRange(st.date);
    const prev = await this.deps.statementsRepository.fySums(
      tx,
      st.driverId,
      fy.from,
      fy.to,
      st.id,
    );
    const tds = tdsDue(rule, tax, tdsBasePaise, prev);
    return {
      adjustmentsPaise,
      carryInPaise,
      tdsBasePaise,
      tdsPaise: tds.tdsPaise,
      tdsRule: {
        ...tds,
        panVerified: tax.panVerified,
        fyBasePaise: prev.basePaise,
        fyTdsPaise: prev.tdsPaise,
      },
      ...totals({
        grossPaise: st.grossPaise,
        deductionsPaise: st.deductionsPaise,
        adjustmentsPaise,
        carryInPaise,
        tdsPaise: tds.tdsPaise,
      }),
    };
  }

  // ── finance (admin, GLOBAL) ──

  async adjust(caller: Caller, id: string, input: { amountPaise: number; reason: string }) {
    const d = this.deps;
    const tdsRules = await d.settingsService.get('tds');
    await d.runInTransaction(async (tx) => {
      const st = await d.statementsRepository.lock(tx, id);
      if (st === null) throw new NotFoundError('Statement');
      if (st.status !== 'AWAITING_APPROVAL' && st.status !== 'ON_HOLD') throw invalid(st.status);
      await d.statementsRepository.createAdjustment(tx, {
        driverId: st.driverId,
        statementId: st.id,
        amountPaise: input.amountPaise,
        kind: 'MANUAL',
        reason: input.reason,
        createdBy: caller.userId,
      });
      const tax = await d.driversService.taxFacts(st.driverId, tx);
      const money = await this.money(
        tx,
        st,
        await d.statementsRepository.adjustmentsOf([st.id], tx),
        st.carryInPaise,
        tdsRules[st.driverType as DriverType],
        tax,
      );
      await d.statementsRepository.update(tx, st.id, money);
      await d.auditService.record(tx, actorOf(caller), {
        action: 'statement.adjusted',
        targetType: 'statement',
        targetId: st.id,
        warehouseId: st.warehouseId,
        reason: input.reason,
        after: { amountPaise: input.amountPaise, payablePaise: money.payablePaise },
      });
    });
    return this.detail(id);
  }

  async hold(caller: Caller, id: string, reason: string) {
    return this.transition(caller, id, ['AWAITING_APPROVAL'], 'ON_HOLD', 'statement.held', reason, {
      holdReason: reason,
      heldBy: caller.userId,
      heldAt: new Date(),
    });
  }

  async release(caller: Caller, id: string) {
    const st = await this.deps.statementsRepository.find(id);
    if (st?.holdReason?.startsWith(NO_RATE_CARD) === true)
      throw conflict('SYSTEM_HOLD', 'Add a rate card: the statement settles again on its own');
    return this.transition(
      caller,
      id,
      ['ON_HOLD'],
      'AWAITING_APPROVAL',
      'statement.released',
      null,
      {
        holdReason: null,
        heldBy: null,
        heldAt: null,
      },
    );
  }

  async reject(caller: Caller, id: string, reason: string) {
    return this.transition(
      caller,
      id,
      ['AWAITING_APPROVAL', 'ON_HOLD'],
      'REJECTED',
      'statement.rejected',
      reason,
      {
        rejectedBy: caller.userId,
        rejectedAt: new Date(),
        rejectReason: reason,
      },
    );
  }

  async retryPayout(caller: Caller, id: string) {
    const r = await this.transition(
      caller,
      id,
      ['PAYOUT_FAILED'],
      'APPROVED',
      'statement.payout_retried',
      null,
      {
        payoutError: null,
        payoutId: null,
      },
    );
    await this.kickPayouts();
    return r;
  }

  private async transition(
    caller: Caller,
    id: string,
    from: readonly string[],
    to: string,
    action: string,
    reason: string | null,
    data: Record<string, unknown>,
  ) {
    const d = this.deps;
    await d.runInTransaction(async (tx) => {
      const st = await d.statementsRepository.lock(tx, id);
      if (st === null) throw new NotFoundError('Statement');
      if (!from.includes(st.status)) throw invalid(st.status);
      await d.statementsRepository.update(tx, id, { ...data, status: to });
      await d.auditService.record(tx, actorOf(caller), {
        action,
        targetType: 'statement',
        targetId: id,
        warehouseId: st.warehouseId,
        reason,
        before: { status: st.status },
        after: { status: to },
      });
      await this.emit(tx, { ...st, status: to }, caller.requestId);
    });
    return this.detail(id);
  }

  /**
   * Approve ≤ 100 statements in one transaction: rows locked in id order, then each driver's row,
   * so TDS (FY totals incl. statements approved earlier in this batch) is computed once, exactly.
   * The approver may not have made an adjustment on any of them. Payouts start after commit.
   */
  async approve(caller: Caller, statementIds: readonly string[]) {
    const d = this.deps;
    const ids = [...new Set(statementIds)];
    const tdsRules = await d.settingsService.get('tds');
    const approved = await d.runInTransaction(async (tx) => {
      const rows = await d.statementsRepository.lockMany(tx, ids);
      if (rows.length !== ids.length) throw new NotFoundError('Statement');
      const bad = rows.filter((r) => r.status !== 'AWAITING_APPROVAL');
      if (bad.length > 0)
        throw conflict('INVALID_STATE', 'Only statements awaiting approval can be approved', {
          statementNos: bad.map((r) => r.statementNo),
        });
      const adjustments = await d.statementsRepository.adjustmentsOf(ids, tx);
      if (adjustments.some((a) => a.createdBy === caller.userId))
        throw samePerson('You adjusted one of these statements; another person must approve');
      const drivers = [...new Set(rows.map((r) => r.driverId))].sort();
      for (const driverId of drivers) {
        await d.driversService.lockProfile(tx, driverId);
        const tax = await d.driversService.taxFacts(driverId, tx);
        const mine = rows
          .filter((r) => r.driverId === driverId)
          .sort((a, b) => a.date.getTime() - b.date.getTime());
        for (const st of mine) {
          const money = await this.money(
            tx,
            st,
            adjustments.filter((a) => a.statementId === st.id),
            st.carryInPaise,
            tdsRules[st.driverType as DriverType],
            tax,
          );
          await d.statementsRepository.update(tx, st.id, {
            ...money,
            status: 'APPROVED',
            approvedBy: caller.userId,
            approvedAt: new Date(),
          });
          await d.auditService.record(tx, actorOf(caller), {
            action: 'statement.approved',
            targetType: 'statement',
            targetId: st.id,
            warehouseId: st.warehouseId,
            after: { payablePaise: money.payablePaise, tdsPaise: money.tdsPaise },
          });
          await this.emit(tx, { ...st, ...money, status: 'APPROVED' }, caller.requestId);
        }
      }
      return rows.length;
    });
    await this.kickPayouts();
    return { approved };
  }

  /** 194C(6) transporter declaration accepted (TDS 0 %); needs a verified PAN. */
  async setTdsExempt(
    caller: Caller,
    driverId: string,
    input: { tdsExempt: boolean; reason: string },
  ) {
    const d = this.deps;
    const tax = await d.driversService.taxFacts(driverId);
    if (input.tdsExempt && !tax.panVerified)
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        'A verified PAN is required for the exemption',
        422,
        {
          details: { reason: 'PAN_NOT_VERIFIED' },
        },
      );
    await d.runInTransaction(async (tx) => {
      await d.driversService.setTdsExempt(tx, driverId, input.tdsExempt);
      await d.auditService.record(tx, actorOf(caller), {
        action: 'driver.tds_exempt_set',
        targetType: 'driver',
        targetId: driverId,
        reason: input.reason,
        before: { tdsExempt: tax.exempt },
        after: { tdsExempt: input.tdsExempt },
      });
    });
    return { driverId, tdsExempt: input.tdsExempt, panMasked: tax.panMasked };
  }

  // ── manual payouts (D-67 amendment 2026-12-04): finance approves, the warehouse pays ──

  /** The releaser's guard: the statement's home warehouse (pool drivers: GLOBAL only). */
  private releasable(caller: Caller, st: StatementRow) {
    requireAt(caller, RELEASE_KEY, st.warehouseId, 'Statement');
    if (st.status !== 'APPROVED') throw invalid(st.status);
  }

  /** Where to send the money: the driver's ACTIVE account in clear. Every read is audited. */
  async payee(caller: Caller, id: string) {
    const d = this.deps;
    const st = await d.statementsRepository.find(id);
    if (st === null) throw new NotFoundError('Statement');
    this.releasable(caller, st);
    const p = await d.bankService.payee(st.driverId);
    if ('held' in p) throw conflict(p.held, 'The driver has no verified bank account to pay into');
    await d.runInTransaction((tx) =>
      d.auditService.record(tx, actorOf(caller), {
        action: 'statement.payee_viewed',
        targetType: 'statement',
        targetId: st.id,
        warehouseId: st.warehouseId,
        after: { bankAccountId: p.bankAccountId },
      }),
    );
    return {
      statementId: st.id,
      statementNo: st.statementNo,
      date: ymd(st.date),
      payablePaise: st.payablePaise,
      payee: p,
    };
  }

  /**
   * The warehouse paid by hand: APPROVED → PAID with the bank reference. Never by the approver or
   * an adjuster (four eyes), only into the driver's ACTIVE account, once (row lock). After the bank
   * sent a payment back, the next one needs its own reference.
   */
  async markPaid(
    caller: Caller,
    id: string,
    input: { reference: string; method: 'BANK_TRANSFER' | 'UPI'; paidOn: string; note?: string },
  ) {
    const d = this.deps;
    if ((await d.settingsService.get('earnings')).payoutMode !== 'MANUAL')
      throw conflict('PAYOUT_MODE_AUTOMATIC', 'Payouts are sent by RazorpayX in this setup');
    if (input.paidOn > indiaToday())
      throw new ValidationError([{ path: 'body.paidOn', message: 'cannot be in the future' }]);
    await d.runInTransaction(async (tx) => {
      const st = await d.statementsRepository.lock(tx, id);
      if (st === null) throw new NotFoundError('Statement');
      this.releasable(caller, st);
      const adjusters = (await d.statementsRepository.adjustmentsOf([st.id], tx)).map(
        (a) => a.createdBy,
      );
      if (st.approvedBy === caller.userId || adjusters.includes(caller.userId))
        throw samePerson('You approved or adjusted this statement; another person must pay it');
      const earlier = await d.statementsRepository.paymentsOf(st.id, tx);
      if (earlier.some((p) => p.utr === input.reference))
        throw conflict(
          'REFERENCE_USED',
          'The bank returned the payment with this reference; enter the reference of the new one',
        );
      const returnedOn = ymd(earlier.at(-1)?.returnedOn);
      if (returnedOn !== null && input.paidOn < returnedOn)
        throw new ValidationError([
          { path: 'body.paidOn', message: `the last payment came back on ${returnedOn}` },
        ]);
      const account = await d.bankService.payoutAccount(st.driverId);
      if ('held' in account)
        throw conflict(account.held, 'The driver has no verified bank account to pay into');
      const data = {
        status: 'PAID',
        utr: input.reference,
        paidAt: toDate(input.paidOn),
        releasedBy: caller.userId,
        payoutMethod: input.method,
        payoutNote: input.note ?? null,
        payeeBankAccountId: account.bankAccountId,
        payoutHoldReason: null,
      };
      await d.statementsRepository.update(tx, st.id, data);
      await d.statementsRepository.addPayment(tx, st, {
        utr: input.reference,
        method: input.method,
        paidAt: data.paidAt,
        paidBy: caller.userId,
        bankAccountId: account.bankAccountId,
        note: input.note ?? null,
      });
      await d.auditService.record(tx, actorOf(caller), {
        action: 'statement.paid_manually',
        targetType: 'statement',
        targetId: st.id,
        warehouseId: st.warehouseId,
        reason: input.note ?? null,
        before: { status: st.status },
        after: {
          status: 'PAID',
          payablePaise: st.payablePaise,
          reference: input.reference,
          method: input.method,
          paidOn: input.paidOn,
          bankAccountId: account.bankAccountId,
        },
      });
      await this.emit(tx, { ...st, status: 'PAID' }, caller.requestId);
    });
    return this.detail(id);
  }

  private async kickPayouts(): Promise<void> {
    try {
      await this.deps.jobsRuntime.enqueue('statement-payouts');
    } catch {
      // Jobs off in this process: the 15-minute schedule picks them up.
    }
  }

  // ── payouts ──

  /**
   * Job (every 15 min + after approvals). A zero day is closed as PAID. MANUAL mode: the warehouse
   * pays by hand (`markPaid`); the job only keeps "payout waits" (bank) up to date. RAZORPAYX mode:
   * approved statements → RazorpayX through payment-service.
   */
  async payoutDue(): Promise<{ sent: number; held: number; paidZero: number }> {
    const d = this.deps;
    const manual = (await d.settingsService.get('earnings')).payoutMode === 'MANUAL';
    let sent = 0;
    let held = 0;
    let paidZero = 0;
    for (const st of await d.statementsRepository.payoutDue(50)) {
      if (st.status === 'APPROVED' && st.payablePaise === 0) {
        if (
          await d.statementsRepository.move(st.id, 'APPROVED', {
            status: 'PAID',
            paidAt: new Date(),
          })
        ) {
          paidZero += 1;
          await d.runInTransaction((tx) => this.emit(tx, { ...st, status: 'PAID' }, 'payouts'));
        }
        continue;
      }
      const found = await d.bankService.payoutAccount(st.driverId);
      const hold =
        'held' in found
          ? found.held
          : !manual && found.fundAccountId === null
            ? ('BANK_NOT_LINKED' as const)
            : null;
      if (hold !== null) held += 1;
      if (manual || hold !== null) {
        if (st.payoutHoldReason !== hold)
          await d.statementsRepository.move(st.id, st.status, { payoutHoldReason: hold });
        continue;
      }
      const fundAccountId = 'held' in found ? '' : (found.fundAccountId ?? '');
      let attempt = st.payoutAttempt;
      if (st.status === 'APPROVED') {
        attempt += 1;
        if (
          !(await d.statementsRepository.move(st.id, 'APPROVED', {
            status: 'PAYOUT_PROCESSING',
            payoutAttempt: attempt,
            payoutHoldReason: null,
          }))
        )
          continue;
        await d.runInTransaction((tx) =>
          this.emit(tx, { ...st, status: 'PAYOUT_PROCESSING' }, 'payouts'),
        );
      }
      const sourceRef = `lgx-stmt:${st.id}:${String(attempt)}`;
      try {
        const p = await d.paymentClient.createPayout({
          sourceRef,
          fundAccountId,
          amountPaise: st.payablePaise,
        });
        sent += 1;
        const status = p.status;
        if (status !== 'CREATED')
          await d.runInTransaction((tx) =>
            this.onPayoutStatus(
              tx,
              {
                payoutId: p.payoutId,
                sourceType: 'LOGISTICS_STATEMENT',
                sourceRef,
                status,
                reason: p.statusReason,
                utr: p.utr,
                amountPaise: p.amountPaise,
                at: new Date().toISOString(),
              },
              'payouts',
            ),
          );
      } catch (err) {
        const status = err instanceof AppError ? err.statusCode : 503;
        d.logger.warn({ err, statementId: st.id, status }, 'statement payout not sent');
        if (status >= 400 && status < 500)
          await d.runInTransaction((tx) =>
            this.failPayout(
              tx,
              st.id,
              attempt,
              err instanceof Error ? err.message : 'Payout refused',
              'payouts',
            ),
          );
      }
    }
    return { sent, held, paidZero };
  }

  /** payout.status_changed.v1 (or the synchronous answer): only the current attempt counts. */
  async onPayoutStatus(tx: Tx, p: PayoutStatusChangedV1, correlationId: string): Promise<void> {
    if (p.sourceType !== 'LOGISTICS_STATEMENT') return;
    const [, id = '', attemptText = ''] = p.sourceRef.split(':');
    const d = this.deps;
    const st = /^[0-9a-f-]{36}$/.test(id) ? await d.statementsRepository.lock(tx, id) : null;
    if (st === null || String(st.payoutAttempt) !== attemptText) return;
    if (p.status === 'PROCESSED' && st.status === 'PAYOUT_PROCESSING') {
      await d.statementsRepository.update(tx, st.id, {
        status: 'PAID',
        paidAt: new Date(p.at),
        utr: p.utr,
        payoutId: p.payoutId,
      });
      await d.statementsRepository.addPayment(tx, st, {
        utr: p.utr,
        method: 'RAZORPAYX',
        paidAt: new Date(p.at),
        payoutId: p.payoutId,
      });
      await this.emit(tx, { ...st, status: 'PAID' }, correlationId);
      return;
    }
    if (
      (p.status === 'FAILED' || p.status === 'REVERSED') &&
      (st.status === 'PAYOUT_PROCESSING' || st.status === 'PAID')
    ) {
      const last =
        st.status === 'PAID'
          ? (await d.statementsRepository.paymentsOf(st.id, tx)).at(-1)
          : undefined;
      if (last !== undefined)
        await d.statementsRepository.updatePayment(tx, last.id, {
          returnStatus: 'RETURNED',
          returnedOn: toDate(indiaToday(new Date(p.at))),
          returnReason: (p.reason ?? p.status).slice(0, 300),
          returnAt: new Date(),
        });
      await this.failPayout(
        tx,
        st.id,
        st.payoutAttempt,
        p.reason ?? p.status,
        correlationId,
        p.payoutId,
      );
      return;
    }
    if (st.payoutId === null && (p.status === 'QUEUED' || p.status === 'PROCESSING'))
      await d.statementsRepository.update(tx, st.id, { payoutId: p.payoutId });
    if (p.status === 'QUEUED')
      await d.exceptionsService.raise(
        tx,
        {
          type: 'PAYOUT_QUEUED_LOW_BALANCE',
          refType: 'statement',
          refId: st.id,
          severity: 'HIGH',
          title: `Payout of ${st.statementNo} queued by RazorpayX (${p.reason ?? 'low balance'})`,
          warehouseId: st.warehouseId,
          driverId: st.driverId,
          details: { payoutId: p.payoutId, amountPaise: p.amountPaise, reason: p.reason },
        },
        correlationId,
      );
  }

  private async failPayout(
    tx: Tx,
    id: string,
    attempt: number,
    error: string,
    correlationId: string,
    payoutId: string | null = null,
  ): Promise<void> {
    const d = this.deps;
    const st = await d.statementsRepository.lock(tx, id);
    if (st?.payoutAttempt !== attempt) return;
    await d.statementsRepository.update(tx, id, {
      status: 'PAYOUT_FAILED',
      payoutError: error.slice(0, 200),
      ...(payoutId === null ? {} : { payoutId }),
    });
    await d.exceptionsService.raise(
      tx,
      {
        type: 'PAYOUT_FAILED',
        refType: 'statement',
        refId: id,
        severity: 'HIGH',
        title: `Payout of ${st.statementNo} failed`,
        warehouseId: st.warehouseId,
        driverId: st.driverId,
        details: { error: error.slice(0, 200), attempt },
      },
      correlationId,
    );
    await this.emit(tx, { ...st, status: 'PAYOUT_FAILED' }, correlationId);
  }

  /** Lost shippers / loggers after a settled day become a deduction on the next statement. */
  async onAssetsReconciled(
    tx: Tx,
    e: DispatchTripAssetsReconciledV1,
    correlationId: string,
  ): Promise<void> {
    const d = this.deps;
    if (e.lostAssetIds.length === 0 || e.driverId === null) return;
    const st = await d.statementsRepository.byTrip(tx, e.tripId);
    if (st === null || st.status === 'DRAFT' || st.holdReason?.startsWith(NO_RATE_CARD) === true)
      return;
    const trip = await d.tripsService.find(e.tripId);
    const profile = await d.driversService.facts(e.driverId);
    const [vehicle] =
      trip?.vehicleId == null ? [] : await d.driversService.vehicleFacts([trip.vehicleId]);
    const rates = await d.rateCardsService.ratesFor({
      warehouseId: e.warehouseId,
      refrigerated: vehicle?.refrigerated ?? false,
      driverType: profile.driverType,
      date: trip?.departedAt ?? new Date(e.confirmedAt),
    });
    if (rates === null || rates.assetLossPaise === 0) return;
    await d.statementsRepository.createAdjustment(tx, {
      driverId: e.driverId,
      amountPaise: -rates.assetLossPaise * e.lostAssetIds.length,
      kind: 'ASSET_LOSS',
      reason: `${String(e.lostAssetIds.length)} shipper / logger not returned (${trip?.tripNo ?? e.tripId})`,
      refId: e.tripId,
    });
    d.logger.info({ tripId: e.tripId, correlationId }, 'asset loss carried to the next statement');
  }

  // ── reads ──

  async detail(id: string) {
    const st = await this.deps.statementsRepository.find(id);
    if (st === null) throw new NotFoundError('Statement');
    return this.view(st);
  }

  private async view(st: StatementRow) {
    const [adjustments, payments] = await Promise.all([
      this.deps.statementsRepository.adjustmentsOf([st.id]),
      this.deps.statementsRepository.paymentsOf(st.id),
    ]);
    return detailView(st, adjustments, payments);
  }

  async list(
    caller: Caller,
    q: {
      warehouseId?: string;
      status?: string;
      driverId?: string;
      from: string;
      to: string;
      cursor?: string;
      limit: number;
    },
  ) {
    if (q.to < q.from || toDate(q.to).getTime() - toDate(q.from).getTime() > 93 * 86_400_000)
      throw new ValidationError([
        { path: 'querystring.to', message: 'from … to must be within 93 days' },
      ]);
    const rows = await this.deps.statementsRepository.list(
      {
        ...listWhere(caller, VIEW_KEY, q.warehouseId),
        date: { gte: toDate(q.from), lte: toDate(q.to) },
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.driverId === undefined ? {} : { driverId: q.driverId }),
      },
      q.cursor,
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    return {
      items: page.map((s) => ({
        ...summaryView(s),
        driverId: s.driverId,
        warehouseId: s.warehouseId,
      })),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async panelDetail(caller: Caller, id: string) {
    const st = await this.deps.statementsRepository.find(id);
    if (st === null) throw new NotFoundError('Statement');
    requireAt(caller, VIEW_KEY, st.warehouseId, 'Statement');
    return this.view(st);
  }

  /** CSV of TDS deducted in a month (approved statements), for the quarterly 26Q return. */
  async tdsReport(month: string): Promise<string> {
    const from = toDate(`${month}-01`);
    const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
    const rows = await this.deps.statementsRepository.approvedBetween(from, to);
    const names = await this.deps.warehouseClient
      .drivers([...new Set(rows.map((r) => r.driverId))].slice(0, 500))
      .catch(() => new Map<string, { name: string }>());
    const pans = new Map<string, string | null>();
    for (const id of new Set(rows.map((r) => r.driverId)))
      pans.set(
        id,
        (await this.deps.driversService.taxFacts(id).catch(() => null))?.panMasked ?? null,
      );
    const rupees = (p: number) => (p / 100).toFixed(2);
    const cell = (v: string | number | null) => {
      const s = String(v ?? '');
      return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
    };
    const head =
      'statementNo,date,driverId,driverName,driverType,panMasked,section,basis,ratePct,tdsBaseRupees,tdsRupees,status';
    const body = rows.map((r) => {
      const t = (r.tdsRule ?? {}) as { section?: string; basis?: string; ratePct?: number };
      return [
        r.statementNo,
        ymd(r.date),
        r.driverId,
        names.get(r.driverId)?.name ?? null,
        r.driverType,
        pans.get(r.driverId) ?? null,
        t.section ?? null,
        t.basis ?? null,
        t.ratePct ?? null,
        rupees(r.tdsBasePaise),
        rupees(r.tdsPaise),
        r.status,
      ]
        .map(cell)
        .join(',');
    });
    return [head, ...body].join('\n') + '\n';
  }

  // ── driver wallet ──

  async wallet(d: Driver) {
    const today = indiaToday();
    const monthStart = toDate(`${today.slice(0, 7)}-01`);
    const rows = await this.deps.statementsRepository.since(
      d.driverId,
      new Date(monthStart.getTime() - 62 * 86_400_000),
    );
    const sum = (pred: (s: StatementRow) => boolean) =>
      rows.filter(pred).reduce((n, s) => n + s.payablePaise, 0);
    const bank = await this.deps.bankService.mine(d);
    const todays = rows.find((s) => ymd(s.date) === today) ?? null;
    return {
      balance: {
        availablePaise: sum((s) => s.status === 'APPROVED' || s.status === 'PAYOUT_PROCESSING'),
        paidThisMonthPaise: sum(
          (s) => s.status === 'PAID' && s.paidAt !== null && s.paidAt >= monthStart,
        ),
        awaitingApprovalPaise: sum(
          (s) => s.status === 'AWAITING_APPROVAL' || s.status === 'ON_HOLD',
        ),
        calculatingPaise: sum((s) => s.status === 'DRAFT'),
      },
      today: todays === null ? null : summaryView(todays),
      recent: rows.slice(0, 5).map(summaryView),
      bank: { account: bank.account, payoutsHeld: bank.payoutsHeld },
      payoutNote:
        (await this.deps.settingsService.get('earnings')).payoutMode === 'MANUAL'
          ? 'Approved earnings are paid to your bank by your warehouse, usually the next working day.'
          : 'Approved earnings are paid to your bank, usually the next working day.',
    };
  }

  async chart(d: Driver, period: 'DAY' | 'WEEK' | 'MONTH') {
    const today = toDate(indiaToday());
    const DAY = 86_400_000;
    const buckets: { label: string; from: Date; to: Date }[] = [];
    if (period === 'DAY')
      for (let i = 6; i >= 0; i -= 1) {
        const from = new Date(today.getTime() - i * DAY);
        buckets.push({ label: ymd(from) ?? '', from, to: new Date(from.getTime() + DAY) });
      }
    else if (period === 'WEEK') {
      const monday = new Date(today.getTime() - ((today.getUTCDay() + 6) % 7) * DAY);
      for (let i = 7; i >= 0; i -= 1) {
        const from = new Date(monday.getTime() - i * 7 * DAY);
        buckets.push({ label: ymd(from) ?? '', from, to: new Date(from.getTime() + 7 * DAY) });
      }
    } else
      for (let i = 5; i >= 0; i -= 1) {
        const from = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - i, 1));
        buckets.push({
          label: (ymd(from) ?? '').slice(0, 7),
          from,
          to: new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1)),
        });
      }
    const rows = (
      await this.deps.statementsRepository.since(d.driverId, buckets[0]?.from ?? today)
    ).filter((s) => s.status !== 'REJECTED');
    const bars = buckets.map((b) => ({
      label: b.label,
      amountPaise: rows
        .filter((s) => s.date >= b.from && s.date < b.to)
        .reduce((n, s) => n + s.payablePaise, 0),
    }));
    return { period, totalPaise: bars.reduce((n, b) => n + b.amountPaise, 0), bars };
  }

  async transactions(d: Driver, q: { status?: string; cursor?: string; limit: number }) {
    const rows = await this.deps.statementsRepository.list(
      { driverId: d.driverId, ...(q.status === undefined ? {} : { status: q.status }) },
      q.cursor,
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    return {
      items: page.map(summaryView),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async mine(d: Driver, id: string) {
    const st = await this.deps.statementsRepository.find(id);
    if (st?.driverId !== d.driverId) throw new NotFoundError('Statement');
    return this.view(st);
  }

  /** Home "Earning Performance": the last 7 days. */
  async homeCard(driverId: string) {
    const today = toDate(indiaToday());
    const from = new Date(today.getTime() - 6 * 86_400_000);
    const rows = (await this.deps.statementsRepository.since(driverId, from)).filter(
      (s) => s.status !== 'REJECTED',
    );
    const bars = Array.from({ length: 7 }, (_, i) => {
      const day = new Date(from.getTime() + i * 86_400_000);
      const s = rows.find((r) => r.date.getTime() === day.getTime());
      return {
        date: ymd(day),
        amountPaise: s?.payablePaise ?? 0,
        calculating: s?.status === 'DRAFT',
      };
    });
    return { periodTotalPaise: bars.reduce((n, b) => n + b.amountPaise, 0), bars };
  }

  async emit(
    tx: Tx,
    s: Pick<StatementRow, 'id' | 'driverId' | 'date' | 'status' | 'payablePaise'>,
    correlationId: string,
  ) {
    await emitLogisticsEvent(
      tx,
      'logistics.statement_status_changed.v1',
      {
        statementId: s.id,
        driverId: s.driverId,
        userId: await this.deps.driversService.userIdOf(s.driverId, tx),
        date: ymd(s.date) ?? '',
        status: s.status,
        payablePaise: s.payablePaise,
        at: new Date().toISOString(),
      },
      correlationId,
    );
  }

  /** D-84: approved statements as money (cost, TDS, payments, money sent back) for the books. */
  async accountingFeed(p: FeedPosition, limit: number) {
    const rows = await this.deps.statementsRepository.accountingFeed(p, limit);
    const ids = [...new Set(rows.map((r) => r.driverId))];
    const names = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 100)
      for (const [id, d] of await this.deps.warehouseClient.drivers(ids.slice(i, i + 100)))
        names.set(id, d.name);
    return rows.map((s) => ({
      id: s.id,
      updatedAt: s.updatedAt,
      statementNo: s.statementNo,
      date: ymd(s.date),
      status: s.status,
      driverId: s.driverId,
      driverName: names.get(s.driverId) ?? null,
      warehouseId: s.warehouseId,
      lines: (s.lines as unknown as Line[]).map(({ label, qty, amountPaise }) => ({
        label,
        qty,
        amountPaise,
      })),
      adjustmentsPaise: s.adjustmentsPaise,
      earnedPaise: s.grossPaise + s.deductionsPaise + s.adjustmentsPaise,
      tdsPaise: s.tdsPaise,
      tdsSection: (s.tdsRule as { section?: string } | null)?.section ?? null,
      payablePaise: s.payablePaise,
      payments: s.payments.map((x) => ({
        attempt: x.attempt,
        amountPaise: x.amountPaise,
        utr: x.utr,
        method: x.method,
        paidAt: x.paidAt,
        returnedOn: x.returnStatus === 'RETURNED' ? ymd(x.returnedOn) : null,
        returnReference: x.returnReference,
      })),
    }));
  }

  /** D-76 #44: driver pay per node (paise) over IST statement days. */
  async payByNode(range: {
    from: string;
    to: string;
  }): Promise<{ warehouseId: string | null; paise: number; statements: number }[]> {
    return this.deps.statementsRepository.payByNode(range.from, range.to);
  }
}

/** Planned route km: node → stops in order → node, straight line × road factor. */
const plannedKm = (
  m: {
    warehouse: { lat: number | null; lng: number | null } | null;
    stops: { address: { lat: number | null; lng: number | null } }[];
  },
  roadFactor: number,
): number => {
  const node =
    m.warehouse?.lat != null && m.warehouse.lng != null
      ? { lat: m.warehouse.lat, lng: m.warehouse.lng }
      : null;
  if (node === null) return 0;
  const pts = m.stops.flatMap((s) =>
    s.address.lat != null && s.address.lng != null
      ? [{ lat: s.address.lat, lng: s.address.lng }]
      : [],
  );
  if (pts.length === 0) return 0;
  const path = [node, ...pts, node];
  let km = 0;
  for (let i = 1; i < path.length; i += 1) {
    const a = path[i - 1];
    const b = path[i];
    if (a !== undefined && b !== undefined) km += kmBetween(a, b);
  }
  return Math.round(km * roadFactor * 10) / 10;
};
