import { ConflictError, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istDay, toDateColumn } from '../../adapters/clock.js';
import { emitAdsEvent } from '../../adapters/events.js';
import { rupees } from '../../adapters/money.js';
import type { VendorActor } from '../../middleware/guards.js';
import type { PricedCode } from '../placements/index.js';
import { taxTaken } from '../wallet/index.js';
import {
  CREDIT_DOWN_MINUTES,
  type Downtime,
  SERVING_ACTIONS,
  cancelShare,
  downtime,
  istMidnight,
} from './bookings.downtime.js';
import { gstOf, payingMoney, priceDays, refundParts } from './bookings.pricing.js';
import type { AdBookingStatus, BookingRow, DayRow, Prisma } from './bookings.repository.js';
import { RELEASE_BEFORE_MS, toBookingView } from './bookings.service.js';
import type { BookingView } from './bookings.types.js';

type Deps = Pick<
  Cradle,
  | 'bookingsRepository'
  | 'bookingsService'
  | 'seatsService'
  | 'walletService'
  | 'invoicesService'
  | 'advertisersService'
  | 'adjustmentsService'
  | 'trackingService'
  | 'runInTransaction'
  | 'jobsRuntime'
  | 'config'
  | 'logger'
>;

const DAY_MS = 86_400_000;
/** Events replay up to 7 days late, so results freeze at last day + 8 days (00:00 IST). */
export const SETTLE_AFTER_MS = 8 * DAY_MS;
/** A free date change needs this long before the first day (guide rule 19). */
const DATE_CHANGE_BEFORE_MS = 7 * DAY_MS;
/** Delivered share (platform-side stops only) below which a credit is raised (FR-ADS-14). */
const DELIVERY_FLOOR = 0.9;
const BATCH = 100;

const SERVING: ReadonlySet<AdBookingStatus> = new Set(['SCHEDULED', 'LIVE', 'PAUSED']);
const IN_REVIEW: ReadonlySet<AdBookingStatus> = new Set([
  'PENDING_AUTHORIZATION',
  'PENDING_VALIDATION',
  'PENDING_CLINICAL',
  'RETURNED',
]);
const CANCELLABLE: ReadonlySet<AdBookingStatus> = new Set([...IN_REVIEW, ...SERVING]);

const net = (d: Pick<DayRow, 'farePaise' | 'discountPaise'>) => d.farePaise - d.discountPaise;
const sum = (xs: readonly bigint[]) => xs.reduce((n, x) => n + x, 0n);
const addDays = (day: string, n: number) =>
  fromDateColumn(new Date(toDateColumn(day).getTime() + n * DAY_MS));
const platformOf = (d: DayRow) => (d.downMinutes as Partial<Downtime> | null)?.platform ?? 0;
const conflict = (message: string, reason: string, extra: object = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });

export interface CancelTerms {
  allowed: boolean;
  tier: 'EARLY' | 'LATE' | 'NONE';
  percent: number;
  /** Seats given back (future days; today too when the ad never went live). */
  releaseDays: string[];
}

/**
 * What happens to a paid booking over time (D-73): serving causes, day close (downtime, ≥ 12 h
 * credits, revenue, completion), auto-release, settle (frozen results + under-delivery) and the
 * vendor's cancel / date change / make-good. Every step locks the booking row and re-checks its
 * status, so a late, early or double job run is a no-op.
 */
export class BookingsLifecycle {
  constructor(private readonly deps: Deps) {}

  // ── Serving causes (rule 21) ──

  /**
   * Applies the full set of pause causes: SCHEDULED/LIVE → PAUSED when one appears, PAUSED →
   * LIVE (or SCHEDULED before the first day) when none is left, else just records the new set.
   * Every change is a SERVING_* timeline event carrying the full set (the downtime replay).
   */
  async setCauses(
    tx: Tx,
    b: BookingRow,
    causes: readonly string[],
    o: {
      data?: Prisma.AdBookingUncheckedUpdateInput;
      actorId: string | null;
      correlationId: string;
      note?: string;
    },
  ): Promise<BookingRow> {
    const next = [...new Set(causes)].sort();
    const data = o.data ?? {};
    const step = { actorId: o.actorId, correlationId: o.correlationId, note: o.note, codes: next };
    if (next.join() === [...b.pauseCauses].sort().join())
      return this.deps.bookingsRepository.update(tx, b.id, data);
    if (next.length > 0 && (b.status === 'SCHEDULED' || b.status === 'LIVE'))
      return this.deps.bookingsService.transition(tx, b, 'PAUSED', {
        ...step,
        action: 'SERVING_PAUSED',
        data: { ...data, pauseCauses: next, pausedFrom: b.status },
      });
    if (next.length === 0 && b.status === 'PAUSED') {
      const started = b.startDate !== null && fromDateColumn(b.startDate) <= istDay();
      return this.deps.bookingsService.transition(tx, b, started ? 'LIVE' : 'SCHEDULED', {
        ...step,
        action: 'SERVING_RESUMED',
        data: {
          ...data,
          pauseCauses: [],
          pausedFrom: null,
          ...(started && b.liveAt === null ? { liveAt: new Date() } : {}),
        },
      });
    }
    const row = await this.deps.bookingsRepository.update(tx, b.id, { ...data, pauseCauses: next });
    await this.deps.bookingsRepository.addEvent(tx, {
      bookingId: b.id,
      action: 'SERVING_CAUSES',
      fromStatus: b.status,
      toStatus: b.status,
      codes: next,
      note: o.note ?? null,
      actorId: o.actorId,
    });
    return row;
  }

  // ── Day close (23:55 IST) ──

  /** Downtime per cause, ≥ 12 h credit, revenue and delivery cells of every running booking. */
  async dayClose(day: string = istDay()): Promise<void> {
    const from = istMidnight(day);
    const to = istMidnight(addDays(day, 1));
    for (const id of await this.deps.bookingsService.runningOn(day))
      try {
        const { before, changes } = await this.deps.bookingsRepository.causeChanges(
          id,
          SERVING_ACTIONS,
          from,
          to,
        );
        await this.closeDay(id, day, downtime(before, changes, from, to));
      } catch (err) {
        this.deps.logger.error({ err, bookingId: id, day }, 'ad day close failed');
      }
  }

  private async closeDay(id: string, day: string, down: Downtime): Promise<void> {
    const { bookingsRepository: repo, bookingsService } = this.deps;
    const settleAt = await this.deps.runInTransaction(async (tx) => {
      const b = await repo.lock(tx, id);
      if (b === null || !SERVING.has(b.status)) return null;
      const days = await repo.days(id, tx);
      const row = days.find((d) => fromDateColumn(d.day) === day);
      if (row === undefined) return null;
      const totalNet = sum(days.map(net));
      let credited = row.creditedAt !== null;
      if (!credited && down.total >= CREDIT_DOWN_MINUTES && b.invoiceId !== null && totalNet > 0n) {
        await bookingsService.refund(tx, b, {
          share: { num: net(row), den: totalNet },
          to: 'WALLET',
          seats: [],
          reason: 'PAUSE_CREDIT',
          key: `PAUSE_CREDIT:${day}`,
          actorId: null,
          correlationId: `day-close:${id}:${day}`,
        });
        credited = true;
      }
      await repo.updateDay(tx, id, row.day, {
        downMinutes: down as unknown as Prisma.InputJsonObject,
        recognisedPaise: credited || totalNet === 0n ? 0n : (net(row) * b.taxablePaise) / totalNet,
        ...(credited && row.creditedAt === null ? { creditedAt: new Date() } : {}),
      });
      await repo.touch(tx, id);
      await this.deps.trackingService.rollup(tx, id, day);
      if (b.endDate === null || fromDateColumn(b.endDate) !== day || b.status === 'SCHEDULED')
        return null;
      await bookingsService.transition(tx, b, 'COMPLETED', {
        action: 'COMPLETED',
        actorId: null,
        correlationId: `day-close:${id}:${day}`,
        data: { completedAt: new Date(), pausedFrom: null },
      });
      return new Date(istMidnight(day).getTime() + SETTLE_AFTER_MS);
    });
    if (settleAt !== null)
      await this.deps.jobsRuntime.schedule(
        { name: 'settle', data: { bookingId: id } },
        settleAt,
        id,
      );
  }

  // ── Auto-release (rule 20) and hold warnings ──

  /** Still in review 24 h before the start → everything back to the wallet, seats freed. */
  async autoRelease(id: string): Promise<void> {
    await this.deps.runInTransaction(async (tx) => {
      const b = await this.deps.bookingsRepository.lock(tx, id);
      if (b === null || !IN_REVIEW.has(b.status) || b.startDate === null) return;
      if (istMidnight(fromDateColumn(b.startDate)).getTime() - RELEASE_BEFORE_MS > Date.now())
        return;
      const correlationId = `auto-release:${id}`;
      await this.deps.bookingsService.refundAll(
        tx,
        b,
        'WALLET',
        'AUTO_RELEASE',
        null,
        correlationId,
      );
      await this.deps.bookingsService.transition(tx, b, 'RELEASED', {
        action: 'AUTO_RELEASED',
        actorId: null,
        correlationId,
        note: 'Not approved 24 h before the first day',
        data: { slaDueAt: null },
      });
    });
  }

  async autoReleaseDue(): Promise<void> {
    const startBy = toDateColumn(istDay(new Date(Date.now() + RELEASE_BEFORE_MS)));
    for (const id of await this.deps.bookingsRepository.releaseDue(startBy, BATCH))
      await this.autoRelease(id).catch((err: unknown) => {
        this.deps.logger.error({ err, bookingId: id }, 'ad auto-release failed');
      });
  }

  /** Tells the vendor a hold ends in 3 minutes (no-op once paid, released or re-held). */
  async holdExpiring(id: string): Promise<void> {
    await this.deps.runInTransaction(async (tx) => {
      const b = await this.deps.bookingsRepository.lock(tx, id);
      if (b?.status !== 'HELD' || b.holdExpiresAt === null || b.holdExpiresAt <= new Date()) return;
      await emitAdsEvent(
        tx,
        'ads.hold_expiring.v1',
        {
          bookingId: b.id,
          bookingNo: b.bookingNo,
          advertiserId: b.advertiserId,
          holdExpiresAt: b.holdExpiresAt.toISOString(),
        },
        `hold-expiring:${b.id}`,
      );
    });
  }

  // ── Settle (last day + 8 days) ──

  /**
   * Freezes the delivery results and checks under-delivery over the days not already credited:
   * only minutes when FarmX-side causes alone stopped the ad count. Below 90 % → a CREDIT request
   * (system-raised, still approved by Finance) for that share, to the card when Razorpay paid.
   */
  async settle(id: string): Promise<void> {
    const { bookingsRepository: repo, trackingService } = this.deps;
    await this.deps.runInTransaction(async (tx) => {
      const b = await repo.lock(tx, id);
      if (b?.status !== 'COMPLETED' || b.resultsFinalAt !== null || b.endDate === null) return;
      if (istMidnight(fromDateColumn(b.endDate)).getTime() + SETTLE_AFTER_MS > Date.now()) return;
      await trackingService.rollup(tx, id, null);
      const results = await trackingService.totals(tx, id);
      await repo.update(tx, id, {
        results: results as unknown as Prisma.InputJsonObject,
        resultsFinalAt: new Date(),
      });
      await repo.addEvent(tx, {
        bookingId: id,
        action: 'RESULTS_FINAL',
        fromStatus: b.status,
        toStatus: b.status,
        actorId: null,
      });
      if (b.invoiceId === null || b.makeGoodOf !== null) return;
      const days = await repo.days(id, tx);
      const open = days.filter((d) => d.creditedAt === null);
      const promised = open.length * 1440;
      const platform = open.reduce((n, d) => n + platformOf(d), 0);
      if (promised === 0 || 1 - platform / promised >= DELIVERY_FLOOR) return;
      const weighted = sum(open.map((d) => net(d) * BigInt(platformOf(d))));
      const den = sum(days.map(net)) * 1440n;
      if (den === 0n) return;
      const share = ((b.totalPaise * weighted * 2n + den * 100n) / (den * 200n)) * 100n;
      const left = b.totalPaise - b.refundedPaise;
      const amountPaise = share < left ? share : left;
      if (amountPaise < 100n) return;
      await this.deps.adjustmentsService.raiseSystem(tx, {
        bookingId: id,
        advertiserId: b.advertiserId,
        amountPaise,
        target: b.paidVia === 'RAZORPAY' ? 'SOURCE' : 'WALLET',
        reason: `Under-delivery: ${String(Math.round((1 - platform / promised) * 100))} % of ${String(open.length)} day(s) delivered`,
        source: 'UNDER_DELIVERY',
      });
    });
  }

  async settleDue(): Promise<void> {
    const endBy = toDateColumn(istDay(new Date(Date.now() - SETTLE_AFTER_MS)));
    for (const id of await this.deps.bookingsRepository.settleDue(endBy, BATCH))
      await this.settle(id).catch((err: unknown) => {
        this.deps.logger.error({ err, bookingId: id }, 'ad settle failed');
      });
  }

  // ── Vendor: cancel, date change, make-good ──

  /** Guide rule 19 tiers on what is still invoiced; once live nothing comes back. */
  cancelTerms(b: BookingRow, now: Date = new Date()): CancelTerms {
    const start = b.startDate === null ? null : fromDateColumn(b.startDate);
    if (!CANCELLABLE.has(b.status) || start === null)
      return { allowed: false, tier: 'NONE', percent: 0, releaseDays: [] };
    const wentLive = b.liveAt !== null;
    const { tier, percent } = cancelShare(istMidnight(start), now, wentLive);
    const today = istDay(now);
    const releaseDays = b.days
      .map(fromDateColumn)
      .filter((d) => (wentLive ? d > today : d >= today));
    return { allowed: true, tier, percent, releaseDays };
  }

  async refundQuote(vendor: VendorActor, id: string) {
    const b = await this.deps.bookingsService.own(vendor.advertiserId, id);
    const terms = this.cancelTerms(b);
    const parts =
      !terms.allowed || terms.percent === 0 || b.invoiceId === null
        ? null
        : await this.deps.runInTransaction(async (tx) => {
            const invoiceId = b.invoiceId ?? '';
            return refundParts({
              billed: await this.deps.invoicesService.lockInvoice(tx, invoiceId),
              credited: await this.deps.invoicesService.creditedParts(tx, invoiceId),
              bonusUsedPaise: b.bonusUsedPaise,
              bonusRefundedPaise: b.bonusRefundedPaise,
              share: { num: BigInt(terms.percent), den: 100n },
              withBonus: true,
            });
          });
    return {
      ...terms,
      refund: rupees(parts?.totalPaise ?? 0n),
      bonusBack: rupees(parts?.bonusPaise ?? 0n),
      to: 'WALLET' as const,
    };
  }

  async cancel(vendor: VendorActor, id: string): Promise<BookingView> {
    const row = await this.deps.runInTransaction(async (tx) => {
      const b = await this.deps.bookingsService.lockOwn(tx, vendor.advertiserId, id);
      const terms = this.cancelTerms(b);
      if (!terms.allowed)
        throw conflict('This booking cannot be cancelled', 'NOT_CANCELLABLE', { status: b.status });
      const correlationId = vendor.requestId ?? b.id;
      if (terms.percent > 0)
        await this.deps.bookingsService.refund(tx, b, {
          share: { num: BigInt(terms.percent), den: 100n },
          to: 'WALLET',
          seats: terms.releaseDays,
          reason: 'VENDOR_CANCEL',
          key: 'cancel',
          actorId: vendor.userId,
          correlationId,
        });
      else await this.deps.bookingsService.releaseSeats(tx, b, 'RELEASE_SOLD', terms.releaseDays);
      return this.deps.bookingsService.transition(tx, b, 'CANCELLED', {
        action: 'CANCELLED',
        actorId: vendor.userId,
        correlationId,
        note: `${terms.tier}: ${String(terms.percent)} % back`,
        data: { cancelledAt: new Date(), slaDueAt: null },
      });
    });
    return toBookingView(row);
  }

  /**
   * The one free date change (≥ 7 days before the start, never live). The whole invoice is
   * credited to the wallet, removed days give their seats back, added days take seats at today's
   * fares (kept days keep theirs) and one new invoice is paid from wallet cash (short → 409
   * TOP_UP_NEEDED, nothing changes).
   */
  async changeDates(vendor: VendorActor, id: string, days: string[]): Promise<BookingView> {
    const { bookingsService, bookingsRepository: repo, walletService, seatsService } = this.deps;
    const card = await bookingsService.cardOrFail();
    const next = bookingsService.checkDays(days, card);
    const row = await this.deps.runInTransaction(async (tx) => {
      const b = await bookingsService.lockOwn(tx, vendor.advertiserId, id);
      if (!IN_REVIEW.has(b.status) && b.status !== 'SCHEDULED')
        throw conflict('Dates can change only before the ad runs', 'NOT_CHANGEABLE', {
          status: b.status,
        });
      if (b.dateChangeUsed) throw conflict('The free date change was used', 'DATE_CHANGE_USED');
      const start = b.startDate === null ? null : fromDateColumn(b.startDate);
      if (start === null || istMidnight(start).getTime() - Date.now() < DATE_CHANGE_BEFORE_MS)
        throw conflict('Dates can change up to 7 days before the start', 'TOO_LATE');
      if (b.placementCode === null || b.audienceFarms === null)
        throw conflict('This booking has no seats', 'NOT_CHANGEABLE');
      const old = b.days.map(fromDateColumn);
      const removed = old.filter((d) => !next.includes(d));
      const added = next.filter((d) => !old.includes(d));
      if (removed.length === 0 && added.length === 0)
        throw new ValidationError([{ path: 'body.days', message: 'choose different days' }]);
      const advertiser = await this.deps.advertisersService.lockActive(tx, b.advertiserId);
      const correlationId = vendor.requestId ?? b.id;
      await bookingsService.refund(tx, b, {
        share: 'REST',
        to: 'WALLET',
        seats: removed,
        reason: 'DATE_CHANGE',
        key: 'date-change',
        actorId: vendor.userId,
        correlationId,
      });
      const key = bookingsService.keyOf(b);
      const price = card.config.placements[b.placementCode as PricedCode];
      const loads =
        added.length === 0
          ? new Map()
          : await seatsService.hold(tx, key, b.seatMandals, added, price.capacity);
      await seatsService.move(tx, key, b.seatMandals, added, 'SELL');
      const kept = (await repo.days(b.id, tx)).filter((d) => next.includes(fromDateColumn(d.day)));
      const priced =
        added.length === 0
          ? []
          : priceDays({
              card: card.config,
              baseFareRupees: price.baseFareRupees,
              reachFarms: b.audienceFarms,
              loads,
              days: added,
              now: new Date(),
              launchPartnerUntil: advertiser.launchPartnerUntil,
            });
      const wallet = await walletService.lock(tx, b.advertiserId);
      const money = payingMoney(
        [...kept, ...priced],
        wallet,
        'WALLET',
        advertiser.stateCode,
        this.deps.config.SELLER_STATE_CODE,
      );
      if (money.totalPaise > wallet.cashPaise)
        throw conflict('Top up the ad wallet to pay for the new days', 'TOP_UP_NEEDED', {
          needed: rupees(money.totalPaise - wallet.cashPaise),
        });
      const taxPaid = taxTaken(wallet, money.totalPaise, gstOf(money));
      await walletService.post(tx, b.advertiserId, [
        {
          bucket: 'CASH',
          kind: 'BOOKING',
          amountPaise: -money.totalPaise,
          taxPaise: -taxPaid,
          entryKey: `pay:${b.id}:dates`,
          bookingId: b.id,
          reason: 'DATE_CHANGE',
          createdBy: vendor.userId,
        },
        {
          bucket: 'BONUS',
          kind: 'BOOKING',
          amountPaise: -money.bonusUsedPaise,
          entryKey: `pay-bonus:${b.id}:dates`,
          bookingId: b.id,
          reason: 'DATE_CHANGE',
          createdBy: vendor.userId,
        },
      ]);
      await repo.replaceDays(tx, b.id, [
        ...kept.map((d) => ({
          day: d.day,
          farePaise: d.farePaise,
          discountPaise: d.discountPaise,
          breakdown: d.breakdown as Prisma.InputJsonObject,
          status: 'SOLD' as const,
        })),
        ...priced.map((d) => ({
          day: toDateColumn(d.day),
          farePaise: d.farePaise,
          discountPaise: d.discountPaise,
          breakdown: d.breakdown as unknown as Prisma.InputJsonObject,
          status: 'SOLD' as const,
        })),
      ]);
      const invoice = await bookingsService.issueInvoice(
        tx,
        b,
        advertiser,
        money,
        taxPaid,
        next.length,
        vendor.userId,
      );
      const updated = await repo.update(tx, b.id, {
        ...money,
        days: next.map(toDateColumn),
        startDate: toDateColumn(next[0] ?? start),
        endDate: toDateColumn(next.at(-1) ?? start),
        invoiceId: invoice.id,
        paidVia: 'WALLET',
        refundedPaise: 0n,
        bonusRefundedPaise: 0n,
        dateChangeUsed: true,
      });
      await repo.addEvent(tx, {
        bookingId: b.id,
        action: 'DATES_CHANGED',
        fromStatus: b.status,
        toStatus: b.status,
        note: `Removed ${removed.join(', ') || 'none'}; added ${added.join(', ') || 'none'}; invoice ${invoice.number}`,
        actorId: vendor.userId,
      });
      return updated;
    });
    await bookingsService.scheduleSla(row);
    return toBookingView(row);
  }

  /** The vendor takes free days instead of a pending under-delivery credit (Finance approves). */
  async makeGood(vendor: VendorActor, id: string, days: string[]) {
    const { bookingsService } = this.deps;
    const b = await bookingsService.own(vendor.advertiserId, id);
    const card = await bookingsService.cardOrFail();
    const next = bookingsService.checkDays(days, card);
    if (b.placementCode === null) throw conflict('This booking has no seats', 'NO_SEATS');
    if (next.length > b.days.length)
      throw new ValidationError([
        { path: 'body.days', message: `at most ${String(b.days.length)} days` },
      ]);
    const loads = await this.deps.seatsService.load(
      bookingsService.keyOf(b),
      b.seatMandals,
      next,
      card.config.placements[b.placementCode as PricedCode].capacity,
    );
    const full = next.filter((d) => loads.get(d)?.full === true);
    if (full.length > 0)
      throw conflict('Some days have no free seat for this audience', 'SEATS_TAKEN', {
        days: full,
      });
    return this.deps.adjustmentsService.chooseMakeGood(vendor, b.id, next);
  }

  /**
   * An approved make-good: a linked zero-fare booking on the chosen days, seats taken now (all
   * or nothing: a day filled meanwhile → 409 SEATS_TAKEN and the approval rolls back).
   */
  async createMakeGood(
    tx: Tx,
    bookingId: string,
    days: readonly string[],
    actorId: string,
  ): Promise<BookingRow> {
    const { bookingsService, bookingsRepository: repo, seatsService } = this.deps;
    const b = await repo.lock(tx, bookingId);
    if (b?.placementCode == null) throw new NotFoundError('Booking');
    const card = await bookingsService.cardOrFail();
    const sorted = [...days].sort();
    const key = bookingsService.keyOf(b);
    await seatsService.hold(
      tx,
      key,
      b.seatMandals,
      sorted,
      card.config.placements[b.placementCode as PricedCode].capacity,
    );
    await seatsService.move(tx, key, b.seatMandals, sorted, 'SELL');
    const n = await repo.nextNumber(tx);
    const first = sorted[0];
    const last = sorted.at(-1);
    if (first === undefined || last === undefined)
      throw new ValidationError([{ path: 'days', message: 'choose at least one day' }]);
    const row = await repo.create(tx, {
      bookingNo: `AD-${istDay().slice(2, 4)}-${String(n).padStart(4, '0')}`,
      advertiserId: b.advertiserId,
      campaignId: b.campaignId,
      objective: b.objective,
      productId: b.productId,
      variantId: b.variantId,
      brandId: b.brandId,
      categoryId: b.categoryId,
      territoryCodes: b.territoryCodes,
      mandalKeys: b.mandalKeys,
      pinCodes: b.pinCodes,
      ageBands: b.ageBands,
      productionTypes: b.productionTypes,
      includeB2c: b.includeB2c,
      seatMandals: b.seatMandals,
      audienceFarms: b.audienceFarms,
      placementCode: b.placementCode,
      days: sorted.map(toDateColumn),
      startDate: toDateColumn(first),
      endDate: toDateColumn(last),
      creativeId: b.creativeId,
      creativeVersion: b.creativeVersion,
      needsClinical: b.needsClinical,
      destination: b.destination,
      status: 'SCHEDULED',
      authorizedBy: b.authorizedBy,
      authorizedAt: b.authorizedAt,
      validatedBy: b.validatedBy,
      validatedAt: b.validatedAt,
      clinicalBy: b.clinicalBy,
      clinicalAt: b.clinicalAt,
      rateCardId: b.rateCardId,
      makeGoodOf: b.id,
      createdBy: actorId,
    });
    await repo.replaceDays(
      tx,
      row.id,
      sorted.map((d) => ({
        day: toDateColumn(d),
        farePaise: 0n,
        discountPaise: 0n,
        breakdown: { makeGood: true },
        status: 'SOLD' as const,
      })),
    );
    for (const [target, note] of [
      [row, `Make-good of ${b.bookingNo}`],
      [b, `Make-good ${row.bookingNo}: ${sorted.join(', ')}`],
    ] as const)
      await repo.addEvent(tx, {
        bookingId: target.id,
        action: 'MAKE_GOOD',
        fromStatus: target === row ? null : target.status,
        toStatus: target.status,
        note,
        actorId,
      });
    await emitAdsEvent(
      tx,
      'ads.booking_status_changed.v1',
      {
        bookingId: row.id,
        bookingNo: row.bookingNo,
        advertiserId: row.advertiserId,
        placementCode: row.placementCode ?? '',
        from: null,
        to: 'SCHEDULED',
        codes: [],
        gate: null,
      },
      `make-good:${row.id}`,
    );
    return row;
  }
}
