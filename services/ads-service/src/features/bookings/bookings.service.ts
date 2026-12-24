import { type StatsRange, istRange } from '@farmx/common/stats';
import { type ApprovalSla, approvalSla } from '@farmx/common/metrics';
import { ConflictError, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { addBusinessMinutes, calendarOf } from '@farmx/common/time';
import type { BrandProduct } from '../../adapters/catalog-clients.js';
import { fromDateColumn, istDay, toDateColumn } from '../../adapters/clock.js';
import { emitAdsEvent } from '../../adapters/events.js';
import { istMidnight } from './bookings.downtime.js';
import { rupees } from '../../adapters/money.js';
import type { VerifyInput } from '../../adapters/payment-client.js';
import type { VendorActor } from '../../middleware/guards.js';
import type { AdvertiserView } from '../advertisers/index.js';
import type { InvoiceView } from '../invoices/index.js';
import {
  type CheckoutView,
  PAYMENT_GRACE_MS,
  PAYMENT_WINDOW_MS,
  type PaymentRow,
} from '../payments/index.js';
import { buyerOf } from '../invoices/index.js';
import type { PlacementCode, PricedCode, RateCardConfig } from '../placements/index.js';
import type { SeatKey } from '../seats/index.js';
import { taxTaken } from '../wallet/index.js';
import {
  type Money,
  type PricedDay,
  type RefundParts,
  gstOf,
  payingMoney,
  priceDays,
  refundParts,
  taxBackOf,
} from './bookings.pricing.js';
import type {
  AdBookingStatus,
  BookingRow,
  CampaignRow,
  DayRow,
  EventRow,
  Prisma,
} from './bookings.repository.js';
import {
  type BookingListQuery,
  type BookingView,
  type CreateBookingInput,
  DESTINATIONS_BY_OBJECTIVE,
  type DayView,
  GATE_STATUS,
  type Gate,
  type ReviewQueueQuery,
  OBJECTIVES,
  type MoneyView,
  type PayMethod,
  type PaymentQuote,
  type UpdateBookingInput,
} from './bookings.types.js';

type Deps = Pick<
  Cradle,
  | 'bookingsRepository'
  | 'seatsService'
  | 'walletService'
  | 'invoicesService'
  | 'paymentsService'
  | 'advertisersService'
  | 'placementsService'
  | 'audiencesService'
  | 'creativesService'
  | 'trackingService'
  | 'productClient'
  | 'runInTransaction'
  | 'jobsRuntime'
  | 'config'
  | 'logger'
>;

/** The booking state machine (D-73). Phase 3 adds the review decisions on these edges. */
export const TRANSITIONS: Record<AdBookingStatus, readonly AdBookingStatus[]> = {
  DRAFT: ['HELD', 'PENDING_AUTHORIZATION'],
  HELD: ['DRAFT', 'PENDING_AUTHORIZATION'],
  PENDING_AUTHORIZATION: ['PENDING_VALIDATION', 'REJECTED', 'RELEASED', 'CANCELLED'],
  PENDING_VALIDATION: [
    'PENDING_CLINICAL',
    'SCHEDULED',
    'RETURNED',
    'REJECTED',
    'RELEASED',
    'CANCELLED',
  ],
  PENDING_CLINICAL: ['SCHEDULED', 'RETURNED', 'REJECTED', 'RELEASED', 'CANCELLED'],
  RETURNED: ['PENDING_VALIDATION', 'RELEASED', 'CANCELLED'],
  SCHEDULED: ['LIVE', 'PAUSED', 'CANCELLED'],
  LIVE: ['PAUSED', 'COMPLETED', 'CANCELLED'],
  PAUSED: ['SCHEDULED', 'LIVE', 'COMPLETED', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
  REJECTED: [],
  RELEASED: [],
};

/** Review SLA in working minutes when no rate card is in force (gate 1 = 4 h, gate 2 = 1 day). */
const DEFAULT_SLA: Record<Gate, number> = { AUTHORIZATION: 240, VALIDATION: 540, CLINICAL: 540 };
const SLA_KEY = {
  AUTHORIZATION: 'authorization',
  VALIDATION: 'validation',
  CLINICAL: 'clinical',
} as const satisfies Record<Gate, string>;

/** The gate a status waits in (undefined: not in review). */
export const gateOf = (status: AdBookingStatus): Gate | undefined =>
  (Object.keys(GATE_STATUS) as Gate[]).find((g) => GATE_STATUS[g] === status);

export interface TransitionStep {
  action: string;
  actorId: string | null;
  correlationId: string;
  note?: string;
  gate?: Gate;
  codes?: string[];
  suggestedText?: string | null;
  data?: Prisma.AdBookingUncheckedUpdateInput;
}

/** Days a booking may reach ahead, and per booking. */
const MAX_AHEAD_DAYS = 180;
const MAX_DAYS = 90;
const SWEEP_BATCH = 100;
/** Auto-release when still in review this long before the first day starts (rule 20). */
export const RELEASE_BEFORE_MS = 24 * 3_600_000;
/** The vendor is told this long before a hold ends. */
const HOLD_WARNING_MS = 3 * 60_000;
const CATEGORY_SCOPED: readonly PlacementCode[] = ['P2_CATEGORY_BANNER', 'P3_SPONSORED_PRODUCT'];

const toMoneyView = (b: BookingRow): MoneyView => ({
  subtotal: rupees(b.subtotalPaise),
  launchDiscount: rupees(b.launchDiscountPaise),
  bonusUsed: rupees(b.bonusUsedPaise),
  taxable: rupees(b.taxablePaise),
  cgst: rupees(b.cgstPaise),
  sgst: rupees(b.sgstPaise),
  igst: rupees(b.igstPaise),
  total: rupees(b.totalPaise),
  totalPaise: Number(b.totalPaise),
  refunded: rupees(b.refundedPaise),
  bonusRefunded: rupees(b.bonusRefundedPaise),
});

const moneyViewOf = (m: Money) => ({
  subtotal: rupees(m.subtotalPaise),
  launchDiscount: rupees(m.launchDiscountPaise),
  bonusUsed: rupees(m.bonusUsedPaise),
  taxable: rupees(m.taxablePaise),
  cgst: rupees(m.cgstPaise),
  sgst: rupees(m.sgstPaise),
  igst: rupees(m.igstPaise),
  total: rupees(m.totalPaise),
  totalPaise: Number(m.totalPaise),
});

export const toBookingView = (b: BookingRow): BookingView => ({
  id: b.id,
  bookingNo: b.bookingNo,
  advertiserId: b.advertiserId,
  campaignId: b.campaignId,
  objective: b.objective,
  productId: b.productId,
  variantId: b.variantId,
  categoryId: b.categoryId,
  brandId: b.brandId,
  audience: {
    territoryCodes: b.territoryCodes,
    mandalKeys: b.mandalKeys,
    pinCodes: b.pinCodes,
    ageBands: b.ageBands,
    productionTypes: b.productionTypes,
    includeB2c: b.includeB2c,
    farms: b.audienceFarms,
    seatMandals: b.seatMandals,
  },
  placementCode: b.placementCode,
  days: b.days.map(fromDateColumn),
  startDate: b.startDate === null ? null : fromDateColumn(b.startDate),
  endDate: b.endDate === null ? null : fromDateColumn(b.endDate),
  creativeId: b.creativeId,
  creativeVersion: b.creativeVersion,
  needsClinical: b.needsClinical,
  destination: b.destination,
  status: b.status,
  statusReason: b.statusReason,
  holdExpiresAt: b.holdExpiresAt?.toISOString() ?? null,
  review: {
    gateEnteredAt: b.gateEnteredAt?.toISOString() ?? null,
    slaDueAt: b.slaDueAt?.toISOString() ?? null,
    slaBreachedAt: b.slaBreachedAt?.toISOString() ?? null,
    authorizedBy: b.authorizedBy,
    authorizedAt: b.authorizedAt?.toISOString() ?? null,
    validatedBy: b.validatedBy,
    validatedAt: b.validatedAt?.toISOString() ?? null,
    clinicalBy: b.clinicalBy,
    clinicalAt: b.clinicalAt?.toISOString() ?? null,
    returnCodes: b.returnCodes,
    returnCount: b.returnCount,
  },
  serving: {
    pauseCauses: b.pauseCauses,
    pausedFrom: b.pausedFrom,
    conditions: b.conditions as Record<string, unknown>,
    liveAt: b.liveAt?.toISOString() ?? null,
    completedAt: b.completedAt?.toISOString() ?? null,
    cancelledAt: b.cancelledAt?.toISOString() ?? null,
    dateChangeUsed: b.dateChangeUsed,
    resultsFinalAt: b.resultsFinalAt?.toISOString() ?? null,
    makeGoodOf: b.makeGoodOf,
  },
  money: toMoneyView(b),
  paidVia: b.paidVia,
  paidAt: b.paidAt?.toISOString() ?? null,
  invoiceId: b.invoiceId,
  editVersion: b.editVersion,
  version: b.version,
  createdAt: b.createdAt.toISOString(),
  updatedAt: b.updatedAt.toISOString(),
});

const toDayView = (d: DayRow): DayView => {
  const fare = d.breakdown as {
    fillTag?: string;
    season?: string;
    leadMultiplier?: number;
    lastMinute?: boolean;
  };
  return {
    day: fromDateColumn(d.day),
    fare: rupees(d.farePaise),
    discount: rupees(d.discountPaise),
    status: d.status,
    fillTag: fare.fillTag ?? 'STANDARD',
    season: fare.season ?? 'NORMAL',
    leadMultiplier: fare.leadMultiplier ?? 1,
    lastMinute: fare.lastMinute ?? false,
    downMinutes: (d.downMinutes as { total?: number } | null)?.total ?? null,
    credited: d.creditedAt !== null,
    recognised: rupees(d.recognisedPaise),
  };
};

const toEventView = (e: EventRow) => ({ ...e, at: e.at.toISOString() });

const conflict = (message: string, reason: string, extra: object = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });

const notFound = () => new NotFoundError('Booking');

/** Scope of a seat set: the category for P2 / P3, '' for the rest. */
export const scopeKeyOf = (code: PlacementCode, categoryId: string | null): string =>
  CATEGORY_SCOPED.includes(code) ? (categoryId ?? '') : '';

/** Every day of a `YYYY-MM` month. */
const daysOfMonth = (month: string): string[] => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const count = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from({ length: count }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
};

const addDays = (day: string, n: number): string =>
  new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);

/**
 * Ad bookings (guide steps 1–6): a draft (objective, product, audience, placement, days,
 * destination) → a 15-minute seat hold priced by the card in force → paid from the wallet or by
 * Razorpay → review gates. One transition() under the booking row lock; lock order
 * booking → advertiser (share) → wallet → seats → invoice sequence.
 */
export class BookingsService {
  constructor(private readonly deps: Deps) {}

  /** Read-only report queries (reports / insights features). */
  get reportReads(): Pick<
    Cradle['bookingsRepository'],
    | 'spend'
    | 'campaignSpend'
    | 'statusCounts'
    | 'createdStats'
    | 'revenue'
    | 'soldBookings'
    | 'activity'
    | 'auctionSegments'
    | 'cohort'
    | 'reviewEvents'
    | 'pauseMinutes'
    | 'servedPage'
    | 'queueCounts'
  > {
    return this.deps.bookingsRepository;
  }

  // ── Reads ──

  /** A vendor's own booking (another advertiser's → 404). */
  async own(advertiserId: string, id: string): Promise<BookingRow> {
    const row = await this.deps.bookingsRepository.find(id);
    if (row?.advertiserId !== advertiserId) throw notFound();
    return row;
  }

  async list(query: BookingListQuery): Promise<Paginated<BookingView>> {
    const page = await this.deps.bookingsRepository.list(query);
    return { ...page, items: page.items.map(toBookingView) };
  }

  /** Booking + slot-days + timeline + payments + tax documents (vendor: own only). */
  async detail(id: string, advertiserId?: string) {
    const row =
      advertiserId === undefined
        ? await this.deps.bookingsRepository.find(id)
        : await this.own(advertiserId, id);
    if (row === null) throw notFound();
    const [days, events, payments, refunds, documents] = await Promise.all([
      this.deps.bookingsRepository.days(id),
      this.deps.bookingsRepository.events(id),
      this.deps.paymentsService.paymentsOfBooking(id),
      this.deps.paymentsService.refundsOfBooking(id),
      this.deps.invoicesService.ofBooking(id),
    ]);
    return {
      ...toBookingView(row),
      slotDays: days.map(toDayView),
      timeline: events.map(toEventView),
      payments: payments.map((p) => ({
        id: p.id,
        status: p.status,
        amount: rupees(p.amountPaise),
        bonusReserved: rupees(p.bonusReservedPaise),
        failureCode: p.failureCode,
        expiresAt: p.expiresAt.toISOString(),
        capturedAt: p.capturedAt?.toISOString() ?? null,
        createdAt: p.createdAt.toISOString(),
      })),
      refunds: refunds.map((r) => ({
        id: r.id,
        amount: rupees(r.amountPaise),
        reason: r.reason,
        status: r.status,
        arn: r.arn,
        createdAt: r.createdAt.toISOString(),
        settledAt: r.settledAt?.toISOString() ?? null,
      })),
      documents: documents.map((d: InvoiceView) => ({
        id: d.id,
        number: d.number,
        kind: d.kind,
        total: d.total,
        issuedAt: d.issuedAt,
        reason: d.reason,
      })),
    };
  }

  async campaigns(advertiserId: string, query: { cursor?: string; limit: number }) {
    const page = await this.deps.bookingsRepository.campaigns(advertiserId, query);
    const rollups = await this.campaignRollups(page.items.map((c) => c.id));
    return {
      ...page,
      items: page.items.map((c) => ({ ...toCampaignView(c), ...rollups(c.id) })),
    };
  }

  /** V-20 rows: bookings per status, spend so far, views, attributed orders / GMV, ROAS (all time). */
  // shortcut: views are summed from farm rows on every call (~40 ms at 20k farm-days); past ~100k farm-days per page read the settled `results` instead.
  private async campaignRollups(campaignIds: string[]) {
    const rows = await this.deps.bookingsRepository.campaignSpend(campaignIds);
    const scope = { bookingIds: rows.map((r) => r.bookingId), from: '2020-01-01', to: istDay() };
    const [delivery, outcomes] = await Promise.all([
      this.deps.trackingService.delivery(scope, 'booking', false),
      this.deps.trackingService.outcomes(scope, 'booking'),
    ]);
    const views = new Map(delivery.map((d) => [d.key, d.impressions]));
    const out = new Map(outcomes.map((o) => [o.key, o]));
    return (campaignId: string) => {
      const mine = rows.filter((r) => r.campaignId === campaignId);
      const spent = mine.reduce((a, r) => a + r.spentPaise, 0n);
      let gmv = 0n;
      let orders = 0;
      for (const r of mine) {
        const o = out.get(r.bookingId);
        gmv += (o?.gmvPaise ?? 0n) + (o?.leadGmvPaise ?? 0n);
        orders += (o?.orders ?? 0) + (o?.leadOrders ?? 0);
      }
      const statuses: Record<string, number> = {};
      for (const r of mine) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      return {
        bookings: mine.length,
        statuses,
        spend: rupees(spent),
        impressions: mine.reduce((a, r) => a + (views.get(r.bookingId) ?? 0), 0),
        orders,
        gmv: rupees(gmv),
        roas: spent === 0n ? null : Math.round((Number(gmv) / Number(spent)) * 100) / 100,
      };
    };
  }

  async campaign(advertiserId: string, id: string) {
    const row = await this.deps.bookingsRepository.findCampaign(id);
    if (row?.advertiserId !== advertiserId) throw new NotFoundError('Campaign');
    const [bookings, rollups] = await Promise.all([
      this.list({ advertiserId, campaignId: id, limit: 100 }),
      this.campaignRollups([id]),
    ]);
    return { ...toCampaignView(row), ...rollups(id), bookings: bookings.items };
  }

  async recentAudiences(advertiserId: string) {
    const rows = await this.deps.bookingsRepository.recentAudiences(advertiserId, 20);
    const seen = new Set<string>();
    const out = [];
    for (const r of rows) {
      const { id, createdAt, audienceFarms, ...audience } = r;
      const key = JSON.stringify(audience);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        bookingId: id,
        ...audience,
        farms: audienceFarms,
        usedAt: createdAt.toISOString(),
      });
      if (out.length === 5) break;
    }
    return out;
  }

  /** Step 1: the four objectives (guide); clearance waits for a clearance-offer source. */
  objectives() {
    return OBJECTIVES.map((objective) => ({
      objective,
      available: objective !== 'CLEARANCE_PUSH',
      reason: objective === 'CLEARANCE_PUSH' ? 'NO_CLEARANCE_OFFERS' : null,
      needs: objective === 'PRODUCT_PROMOTION' ? ['productId', 'variantId'] : ['brandId'],
      destinations: DESTINATIONS_BY_OBJECTIVE[objective],
    }));
  }

  /** Step 1: the PUBLISHED products of the advertiser's brands, with every active pack. */
  async eligibleProducts(advertiserId: string, page: { cursor?: string; limit: number }) {
    const advertiser = await this.deps.advertisersService.get(advertiserId);
    if (advertiser.brandIds.length === 0) return { items: [], nextCursor: null, limit: page.limit };
    const res = await this.deps.productClient.brandProducts(advertiser.brandIds, page);
    return { ...res, limit: page.limit };
  }

  // ── Drafts ──

  /** The advertiser's product + pack (PUBLISHED, one of its brands), or 422. */
  private async productOf(
    advertiser: AdvertiserView,
    productId: string,
    variantId: string | undefined,
  ): Promise<{ product: BrandProduct; variant: BrandProduct['variants'][number] | null }> {
    const page =
      advertiser.brandIds.length === 0
        ? { items: [] }
        : await this.deps.productClient.brandProducts(advertiser.brandIds, { limit: 1 }, [
            productId,
          ]);
    const product = page.items[0];
    if (product === undefined)
      throw new ValidationError([
        { path: 'body.productId', message: 'is not a published product of your brands' },
      ]);
    const variant =
      variantId === undefined ? null : (product.variants.find((v) => v.id === variantId) ?? null);
    if (variantId !== undefined && variant === null)
      throw new ValidationError([
        { path: 'body.variantId', message: 'is not an active pack of this product' },
      ]);
    return { product, variant };
  }

  /** Product / brand / category fields of an objective (validated against the advertiser). */
  private async subjectOf(
    advertiser: AdvertiserView,
    objective: CreateBookingInput['objective'],
    input: Pick<CreateBookingInput, 'productId' | 'variantId' | 'brandId' | 'categoryId'>,
  ) {
    if (objective === 'CLEARANCE_PUSH')
      throw conflict('Clearance offers are not available yet', 'OBJECTIVE_UNAVAILABLE');
    if (objective === 'PRODUCT_PROMOTION' || input.productId !== undefined) {
      if (
        input.productId === undefined ||
        (objective === 'PRODUCT_PROMOTION' && input.variantId === undefined)
      )
        throw new ValidationError([
          { path: 'body.productId', message: 'and variantId are required' },
        ]);
      const { product, variant } = await this.productOf(
        advertiser,
        input.productId,
        input.variantId,
      );
      return {
        productId: product.id,
        variantId: variant?.id ?? null,
        brandId: product.brand.id,
        categoryId: product.categoryId,
        b2cLock: product.isPrescriptionRequired
          ? 'PRESCRIPTION_ONLY'
          : variant !== null && !variant.isB2cEligible
            ? 'PACK_NOT_B2C'
            : null,
      };
    }
    if (input.brandId === undefined || !advertiser.brandIds.includes(input.brandId))
      throw new ValidationError([{ path: 'body.brandId', message: 'must be one of your brands' }]);
    return {
      productId: null,
      variantId: null,
      brandId: input.brandId,
      categoryId: input.categoryId ?? null,
      b2cLock: null,
    };
  }

  /** Why B2C buyers cannot see this product (Rx, or a pack not sold to B2C); null = they can. */
  async b2cLockOf(
    advertiserId: string,
    productId: string,
    variantId?: string,
  ): Promise<string | null> {
    const advertiser = await this.deps.advertisersService.get(advertiserId);
    const subject = await this.subjectOf(advertiser, 'PRODUCT_PROMOTION', {
      productId,
      variantId:
        variantId ??
        (await this.productOf(advertiser, productId, undefined)).product.variants[0]?.id,
    });
    return subject.b2cLock;
  }

  async create(vendor: VendorActor, input: CreateBookingInput): Promise<BookingView> {
    const advertiser = await this.deps.advertisersService.get(vendor.advertiserId);
    const subject = await this.subjectOf(advertiser, input.objective, input);
    return this.deps.runInTransaction(async (tx) => {
      await this.deps.advertisersService.lockActive(tx, vendor.advertiserId);
      const repo = this.deps.bookingsRepository;
      let campaignId = input.campaignId;
      if (campaignId === undefined) {
        const campaign = await repo.createCampaign(tx, {
          advertiserId: vendor.advertiserId,
          name: input.campaignName ?? 'Campaign',
          objective: input.objective,
          createdBy: vendor.userId,
        });
        campaignId = campaign.id;
      } else {
        const campaign = await repo.findCampaign(campaignId, tx);
        if (campaign?.advertiserId !== vendor.advertiserId) throw new NotFoundError('Campaign');
        if (campaign.objective !== input.objective)
          throw new ValidationError([
            { path: 'body.objective', message: `must be ${campaign.objective} (the campaign's)` },
          ]);
      }
      const n = await repo.nextNumber(tx);
      const row = await repo.create(tx, {
        bookingNo: `AD-${istDay().slice(2, 4)}-${String(n).padStart(4, '0')}`,
        advertiserId: vendor.advertiserId,
        campaignId,
        objective: input.objective,
        productId: subject.productId,
        variantId: subject.variantId,
        brandId: subject.brandId,
        categoryId: subject.categoryId,
        destination: DESTINATIONS_BY_OBJECTIVE[input.objective][0] ?? null,
        createdBy: vendor.userId,
      });
      await repo.addEvent(tx, {
        bookingId: row.id,
        action: 'CREATED',
        toStatus: 'DRAFT',
        actorId: vendor.userId,
      });
      return toBookingView(row);
    });
  }

  /** Edits a DRAFT (or a HELD booking: its hold is released first). Bumps editVersion. */
  async update(vendor: VendorActor, id: string, input: UpdateBookingInput): Promise<BookingView> {
    const current = await this.own(vendor.advertiserId, id);
    const advertiser = await this.deps.advertisersService.get(vendor.advertiserId);
    const productChange =
      input.productId !== undefined || input.variantId !== undefined || input.brandId !== undefined;
    const subject = productChange
      ? await this.subjectOf(advertiser, current.objective, {
          productId: input.productId ?? current.productId ?? undefined,
          variantId: input.variantId ?? current.variantId ?? undefined,
          brandId: input.brandId ?? current.brandId ?? undefined,
          ...(input.categoryId === undefined || input.categoryId === null
            ? {}
            : { categoryId: input.categoryId }),
        })
      : null;
    const audience = input.audience;
    if (audience?.includeB2c === true) {
      const lock =
        subject?.b2cLock ??
        (current.productId === null
          ? null
          : (
              await this.subjectOf(advertiser, current.objective, {
                productId: current.productId,
                ...(current.variantId === null ? {} : { variantId: current.variantId }),
              })
            ).b2cLock);
      if (lock !== null)
        throw new ValidationError([
          { path: 'body.audience.includeB2c', message: `not allowed (${lock})` },
        ]);
    }
    const counted =
      audience === undefined ? null : await this.deps.audiencesService.count(audience);
    const card = input.placementCode === undefined ? null : await this.cardOrFail();
    if (input.placementCode !== undefined)
      this.checkPlacementFor(current.objective, input.placementCode);
    if (
      input.destination !== undefined &&
      !DESTINATIONS_BY_OBJECTIVE[current.objective].includes(input.destination)
    )
      throw new ValidationError([
        { path: 'body.destination', message: `is not a destination of ${current.objective}` },
      ]);
    const days = input.days === undefined ? undefined : this.checkDays(input.days, card);
    if (typeof input.creativeId === 'string') {
      const creative = await this.deps.creativesService.find(input.creativeId);
      if (creative?.advertiserId !== vendor.advertiserId) throw new NotFoundError('Creative');
    }

    return this.deps.runInTransaction(async (tx) => {
      const repo = this.deps.bookingsRepository;
      const b = await this.lockOwn(tx, vendor.advertiserId, id);
      if (b.version !== input.expectedVersion)
        throw conflict('Changed by someone else; reload and try again', 'VERSION_CONFLICT', {
          currentVersion: b.version,
        });
      await this.guardEditable(tx, b);
      let base = b;
      if (b.status === 'HELD')
        base = await this.dropHold(tx, b, 'EDITED', vendor.userId, vendor.requestId ?? b.id);
      const data: Prisma.AdBookingUncheckedUpdateInput = {
        ...(subject === null
          ? {}
          : {
              productId: subject.productId,
              variantId: subject.variantId,
              brandId: subject.brandId,
              categoryId: subject.categoryId,
            }),
        ...(input.categoryId === undefined || subject !== null
          ? {}
          : { categoryId: input.categoryId }),
        ...(audience === undefined || counted === null
          ? {}
          : {
              ...audience,
              seatMandals: counted.byMandal
                .filter((m) => m.farms > 0)
                .map((m) => m.mandalKey)
                .sort(),
              audienceFarms: counted.reachable,
            }),
        ...(input.placementCode === undefined ? {} : { placementCode: input.placementCode }),
        ...(days === undefined
          ? {}
          : {
              days: days.map(toDateColumn),
              startDate: days.length === 0 ? null : toDateColumn(days[0] ?? ''),
              endDate: days.length === 0 ? null : toDateColumn(days.at(-1) ?? ''),
            }),
        ...(input.destination === undefined ? {} : { destination: input.destination }),
        ...(input.creativeId === undefined ? {} : { creativeId: input.creativeId }),
        editVersion: { increment: 1 },
      };
      const row = await repo.update(tx, base.id, data);
      await repo.addEvent(tx, {
        bookingId: id,
        action: 'EDITED',
        fromStatus: row.status,
        toStatus: row.status,
        actorId: vendor.userId,
      });
      return toBookingView(row);
    });
  }

  async remove(vendor: VendorActor, id: string): Promise<void> {
    await this.deps.runInTransaction(async (tx) => {
      const b = await this.lockOwn(tx, vendor.advertiserId, id);
      await this.guardEditable(tx, b);
      if (b.status === 'HELD') await this.releaseSeats(tx, b, 'RELEASE_HELD');
      await this.deps.bookingsRepository.remove(tx, b.id);
    });
  }

  // ── Placements, calendar, quote ──

  async cardOrFail() {
    const card = await this.deps.placementsService.cardInForce();
    if (card === null) throw conflict('No rate card is approved yet', 'NO_RATE_CARD');
    return card;
  }

  private checkPlacementFor(objective: BookingRow['objective'], code: PricedCode): void {
    if (code === 'P6_CLEARANCE' && objective !== 'CLEARANCE_PUSH')
      throw new ValidationError([
        { path: 'body.placementCode', message: 'P6 is only for clearance pushes' },
      ]);
  }

  /** Sorted, unique, tomorrow … +180 days, not on a blackout day. */
  checkDays(days: readonly string[], card: { config: RateCardConfig } | null): string[] {
    const sorted = [...new Set(days)].sort();
    const today = istDay();
    const last = addDays(today, MAX_AHEAD_DAYS);
    const bad = sorted.filter((d) => d <= today || d > last);
    if (bad.length > 0)
      throw new ValidationError([
        {
          path: 'body.days',
          message: `must be after today and within ${String(MAX_AHEAD_DAYS)} days: ${bad.join(', ')}`,
        },
      ]);
    if (sorted.length > MAX_DAYS)
      throw new ValidationError([
        { path: 'body.days', message: `at most ${String(MAX_DAYS)} days` },
      ]);
    const blackout = card?.config.blackoutDays.filter((d) => sorted.includes(d)) ?? [];
    if (blackout.length > 0)
      throw new ValidationError([
        { path: 'body.days', message: `blackout days: ${blackout.join(', ')}` },
      ]);
    return sorted;
  }

  /** Active, priced placements with their base fare and seats per day (step 3). */
  async placements() {
    const all = await this.deps.placementsService.listPlacements();
    return all.filter((p) => p.status === 'ACTIVE' && p.baseFare !== null);
  }

  keyOf(b: Pick<BookingRow, 'placementCode' | 'categoryId'>, code?: PricedCode): SeatKey {
    const placementCode = (code ?? b.placementCode) as PricedCode;
    return { placementCode, scopeKey: scopeKeyOf(placementCode, b.categoryId) };
  }

  /**
   * One month of a placement for a draft's audience: per day available or why not, the seat tag
   * and the fare as if booked alone that day.
   */
  async calendar(vendor: VendorActor, code: PricedCode, month: string, bookingId: string) {
    const b = await this.own(vendor.advertiserId, bookingId);
    if (b.seatMandals.length === 0 || b.audienceFarms === null)
      throw conflict('Choose the audience first', 'NO_AUDIENCE');
    this.checkPlacementFor(b.objective, code);
    if (CATEGORY_SCOPED.includes(code) && b.categoryId === null)
      throw conflict('This placement needs a category', 'NO_CATEGORY');
    const card = await this.cardOrFail();
    const price = card.config.placements[code];
    const advertiser = await this.deps.advertisersService.get(vendor.advertiserId);
    const days = daysOfMonth(month);
    const loads = await this.deps.seatsService.load(
      this.keyOf(b, code),
      b.seatMandals,
      days,
      price.capacity,
    );
    const now = new Date();
    const today = istDay(now);
    const last = addDays(today, MAX_AHEAD_DAYS);
    const fares = new Map(
      priceDays({
        card: card.config,
        baseFareRupees: price.baseFareRupees,
        reachFarms: b.audienceFarms,
        loads,
        days: days.filter((d) => d > today && d <= last),
        now,
        launchPartnerUntil: advertiser.launchPartnerUntil,
      }).map((d) => [d.day, d]),
    );
    return {
      placementCode: code,
      month,
      audienceFarms: b.audienceFarms,
      mandals: b.seatMandals.length,
      days: days.map((day) => {
        const load = loads.get(day);
        const fare = fares.get(day);
        const reason =
          day <= today
            ? 'PAST'
            : day > last
              ? 'TOO_FAR'
              : card.config.blackoutDays.includes(day)
                ? 'BLACKOUT'
                : load?.full === true
                  ? 'FULL'
                  : null;
        return {
          day,
          available: reason === null,
          reason,
          seatsLeft: load === undefined ? null : load.total - load.taken,
          fillTag: reason === null ? (fare?.breakdown.fillTag ?? null) : null,
          fare: reason === null && fare !== undefined ? rupees(fare.farePaise) : null,
          launchDiscount: reason === null && fare !== undefined ? rupees(fare.discountPaise) : null,
        };
      }),
    };
  }

  /** Fares and totals for a draft's audience (nothing is held). */
  async quote(
    vendor: VendorActor,
    input: { bookingId: string; placementCode?: PricedCode; days?: string[] },
  ) {
    const b = await this.own(vendor.advertiserId, input.bookingId);
    const code = input.placementCode ?? (b.placementCode as PricedCode | null);
    const days = input.days ?? b.days.map(fromDateColumn);
    if (code === null || days.length === 0)
      throw conflict('Choose a placement and days first', 'NOT_READY');
    if (b.seatMandals.length === 0 || b.audienceFarms === null)
      throw conflict('Choose the audience first', 'NO_AUDIENCE');
    const card = await this.cardOrFail();
    this.checkPlacementFor(b.objective, code);
    const sorted = this.checkDays(days, card);
    const price = card.config.placements[code];
    const [advertiser, wallet] = await Promise.all([
      this.deps.advertisersService.get(vendor.advertiserId),
      this.deps.walletService.view(vendor.advertiserId),
    ]);
    const loads = await this.deps.seatsService.load(
      this.keyOf(b, code),
      b.seatMandals,
      sorted,
      price.capacity,
    );
    const priced = priceDays({
      card: card.config,
      baseFareRupees: price.baseFareRupees,
      reachFarms: b.audienceFarms,
      loads,
      days: sorted,
      now: new Date(),
      launchPartnerUntil: advertiser.launchPartnerUntil,
    });
    const full = sorted.filter((d) => loads.get(d)?.full === true);
    const { money } = this.payNow(priced, wallet, advertiser.stateCode);
    return {
      placementCode: code,
      rateCardRevision: card.revision,
      audienceFarms: b.audienceFarms,
      fullDays: full,
      days: priced.map((d) => ({
        day: d.day,
        fare: rupees(d.farePaise),
        launchDiscount: rupees(d.discountPaise),
        fillTag: d.breakdown.fillTag,
        season: d.breakdown.season,
        leadDays: d.breakdown.leadDays,
        lastMinute: d.breakdown.lastMinute,
      })),
      money: moneyViewOf(money),
    };
  }

  // ── Hold ──

  /** What still blocks a hold (the review screen lists the same). */
  private problems(
    b: BookingRow,
    card: { config: RateCardConfig } | null,
    placementActive: boolean,
    creative: readonly string[],
  ): string[] {
    const out: string[] = [...creative];
    const today = istDay();
    if (b.placementCode === null) out.push('NO_PLACEMENT');
    else if (!placementActive) out.push('PLACEMENT_NOT_ACTIVE');
    else if (CATEGORY_SCOPED.includes(b.placementCode) && b.categoryId === null)
      out.push('NO_CATEGORY');
    const first = b.days[0];
    if (first === undefined) out.push('NO_DAYS');
    else if (fromDateColumn(first) <= today) out.push('DAY_IN_PAST');
    if (card !== null && b.days.some((d) => card.config.blackoutDays.includes(fromDateColumn(d))))
      out.push('BLACKOUT_DAY');
    if (b.seatMandals.length === 0 || b.audienceFarms === null) out.push('NO_AUDIENCE');
    else if (card !== null && b.audienceFarms < card.config.minAudienceFarms)
      out.push('AUDIENCE_TOO_SMALL');
    if (b.destination === null) out.push('NO_DESTINATION');
    return out;
  }

  /**
   * Takes one seat per audience mandal per day for 15 minutes, all or nothing, priced by the card
   * in force at the seats' fill now (each day's fare is kept on the booking).
   */
  async hold(vendor: VendorActor, id: string): Promise<BookingView> {
    const before = await this.own(vendor.advertiserId, id);
    if (before.status !== 'DRAFT')
      throw conflict('Only a draft can be held', 'NOT_DRAFT', { status: before.status });
    const card = await this.cardOrFail();
    const placements = await this.deps.placementsService.listPlacements();
    const active = placements.some((p) => p.code === before.placementCode && p.status === 'ACTIVE');
    const counted = await this.deps.audiencesService.count({
      territoryCodes: before.territoryCodes,
      mandalKeys: before.mandalKeys,
      pinCodes: before.pinCodes,
      ageBands: before.ageBands,
      productionTypes: before.productionTypes,
      includeB2c: before.includeB2c,
    });
    const fresh = {
      ...before,
      seatMandals: counted.byMandal
        .filter((m) => m.farms > 0)
        .map((m) => m.mandalKey)
        .sort(),
      audienceFarms: counted.reachable,
    };
    const problems = this.problems(fresh, card, active, await this.creativeProblems(fresh));
    if (problems.length > 0)
      throw conflict('The booking is not ready to hold', 'NOT_READY', { problems });
    const code = fresh.placementCode as PricedCode;
    const price = card.config.placements[code];
    const days = fresh.days.map(fromDateColumn);

    const row = await this.deps.runInTransaction(async (tx) => {
      const advertiser = await this.deps.advertisersService.lockActive(tx, vendor.advertiserId);
      const b = await this.lockOwn(tx, vendor.advertiserId, id);
      if (b.status !== 'DRAFT' || b.editVersion !== before.editVersion)
        throw conflict('Changed meanwhile; review and hold again', 'CHANGED');
      const loads = await this.deps.seatsService.hold(
        tx,
        this.keyOf(b),
        fresh.seatMandals,
        days,
        price.capacity,
      );
      const priced = priceDays({
        card: card.config,
        baseFareRupees: price.baseFareRupees,
        reachFarms: fresh.audienceFarms,
        loads,
        days,
        now: new Date(),
        launchPartnerUntil: advertiser.launchPartnerUntil,
      });
      const wallet = await this.deps.walletService.view(vendor.advertiserId);
      const { money } = this.payNow(priced, wallet, advertiser.stateCode);
      await this.deps.bookingsRepository.replaceDays(tx, b.id, priced.map(dayRowOf));
      return this.transition(tx, b, 'HELD', {
        action: 'HELD',
        actorId: vendor.userId,
        correlationId: vendor.requestId ?? b.id,
        data: {
          seatMandals: fresh.seatMandals,
          audienceFarms: fresh.audienceFarms,
          holdExpiresAt: new Date(Date.now() + card.config.holdMinutes * 60_000),
          rateCardId: card.id,
          ...money,
        },
      });
    });
    if (row.holdExpiresAt !== null) {
      await this.deps.jobsRuntime.schedule(
        { name: 'hold-expire', data: { bookingId: id } },
        row.holdExpiresAt,
        id,
      );
      await this.deps.jobsRuntime.schedule(
        { name: 'hold-expiring', data: { bookingId: id } },
        new Date(row.holdExpiresAt.getTime() - HOLD_WARNING_MS),
        id,
      );
    }
    return toBookingView(row);
  }

  /** The vendor lets the hold go (seats back, the draft stays). */
  async release(vendor: VendorActor, id: string): Promise<BookingView> {
    return this.deps.runInTransaction(async (tx) => {
      const b = await this.lockOwn(tx, vendor.advertiserId, id);
      if (b.status !== 'HELD') throw conflict('Only a held booking can be released', 'NOT_HELD');
      await this.guardEditable(tx, b);
      return toBookingView(
        await this.dropHold(tx, b, 'RELEASED_BY_VENDOR', vendor.userId, vendor.requestId ?? b.id),
      );
    });
  }

  /** Hold job / sweeper: HELD past its hold with no open payment → DRAFT. */
  async expireHold(id: string): Promise<void> {
    await this.deps.runInTransaction((tx) => this.releaseIfExpired(tx, id));
  }

  async releaseIfExpired(tx: Tx, id: string): Promise<void> {
    const b = await this.deps.bookingsRepository.lock(tx, id);
    if (b?.status !== 'HELD' || b.holdExpiresAt === null || b.holdExpiresAt > new Date()) return;
    if ((await this.deps.paymentsService.pendingOfBooking(tx, id)) !== null) return;
    await this.dropHold(tx, b, 'HOLD_EXPIRED', null, `hold-expire:${id}`);
  }

  async expireHoldsDue(): Promise<void> {
    for (const id of await this.deps.bookingsRepository.heldExpired(new Date(), SWEEP_BATCH))
      await this.expireHold(id).catch((err: unknown) => {
        this.deps.logger.warn({ err, bookingId: id }, 'ad hold expiry failed');
      });
  }

  private async dropHold(
    tx: Tx,
    b: BookingRow,
    action: string,
    actorId: string | null,
    correlationId: string,
  ) {
    await this.releaseSeats(tx, b, 'RELEASE_HELD');
    await this.deps.bookingsRepository.replaceDays(tx, b.id, []);
    return this.transition(tx, b, 'DRAFT', {
      action,
      actorId,
      correlationId,
      data: { holdExpiresAt: null },
    });
  }

  /** Frees the seats of the booking's days (or only `days`): held or sold. */
  async releaseSeats(
    tx: Tx,
    b: BookingRow,
    step: 'RELEASE_HELD' | 'RELEASE_SOLD',
    days: readonly string[] = b.days.map(fromDateColumn),
  ) {
    if (b.placementCode === null || days.length === 0) return;
    await this.deps.seatsService.move(tx, this.keyOf(b), b.seatMandals, days, step);
  }

  // ── Review, destinations, pay ──

  async destinations(vendor: VendorActor, id: string) {
    const b = await this.own(vendor.advertiserId, id);
    return DESTINATIONS_BY_OBJECTIVE[b.objective].map((d) => ({
      destination: d,
      selected: b.destination === d,
      available: d !== 'CLEARANCE_OFFER',
      reason: d === 'CLEARANCE_OFFER' ? 'NO_CLEARANCE_OFFERS' : null,
      needs: d === 'PRODUCT_PAGE' ? 'productId' : d === 'CATEGORY_PAGE' ? 'categoryId' : null,
    }));
  }

  /**
   * What paying takes now. From the wallet when its cash (with the bonus after it) is enough, else by
   * card; the two can differ, because a card payment uses a bonus only when no paid credit is left.
   */
  private payNow(
    days: Parameters<typeof payingMoney>[0],
    view: { cashPaise: number; bonusPaise: number },
    buyerState: string,
  ) {
    const wallet = { cashPaise: BigInt(view.cashPaise), bonusPaise: BigInt(view.bonusPaise) };
    const seller = this.deps.config.SELLER_STATE_CODE;
    const byWallet = payingMoney(days, wallet, 'WALLET', buyerState, seller);
    const byCard = payingMoney(days, wallet, 'RAZORPAY', buyerState, seller);
    const possible = byWallet.totalPaise <= wallet.cashPaise;
    return {
      money: possible ? byWallet : byCard,
      byCard,
      payFromWallet: {
        possible,
        shortBy: rupees(possible ? 0n : byWallet.totalPaise - wallet.cashPaise),
      },
    };
  }

  /** Step 5: the held booking, its fares and what paying takes now (bonus as of now). */
  async review(vendor: VendorActor, id: string) {
    const b = await this.own(vendor.advertiserId, id);
    const [days, wallet, advertiser, card] = await Promise.all([
      this.deps.bookingsRepository.days(id),
      this.deps.walletService.view(vendor.advertiserId),
      this.deps.advertisersService.get(vendor.advertiserId),
      this.deps.placementsService.cardInForce(),
    ]);
    const pay = days.length === 0 ? null : this.payNow(days, wallet, advertiser.stateCode);
    const placements = await this.deps.placementsService.listPlacements();
    const active = placements.some((p) => p.code === b.placementCode && p.status === 'ACTIVE');
    return {
      booking: toBookingView(b),
      slotDays: days.map(toDayView),
      money: pay === null ? null : moneyViewOf(pay.money),
      /** The same days paid by card or UPI. */
      byCard: pay === null ? null : moneyViewOf(pay.byCard),
      wallet: { cash: wallet.cash, bonus: wallet.bonus },
      payFromWallet: pay?.payFromWallet ?? null,
      problems:
        b.status === 'DRAFT' ? this.problems(b, card, active, await this.creativeProblems(b)) : [],
    };
  }

  /**
   * Pays a HELD booking. WALLET: cash (and bonus) debited, seats sold, tax invoice issued, off to
   * review — all in one transaction. RAZORPAY: bonus reserved, a 15-minute checkout opened, the
   * hold kept 2 minutes past it; the capture finishes the booking (also if it comes late).
   */
  async pay(
    vendor: VendorActor,
    id: string,
    method: PayMethod,
  ): Promise<{ booking: BookingView; checkout: CheckoutView | null }> {
    const problems = await this.creativeProblems(await this.own(vendor.advertiserId, id));
    if (problems.length > 0)
      throw conflict('Fix the creative before paying', 'CREATIVE_NOT_READY', { problems });
    if (method === 'WALLET') {
      const row = await this.deps.runInTransaction(async (tx) => {
        const b = await this.lockHeld(tx, vendor.advertiserId, id);
        const advertiser = await this.deps.advertisersService.lockActive(tx, vendor.advertiserId);
        const wallet = await this.deps.walletService.lock(tx, vendor.advertiserId);
        if (wallet.closedAt !== null) throw conflict('The ad wallet is closed', 'WALLET_CLOSED');
        const days = await this.deps.bookingsRepository.days(b.id, tx);
        const money = payingMoney(
          days,
          wallet,
          'WALLET',
          advertiser.stateCode,
          this.deps.config.SELLER_STATE_CODE,
        );
        const taxPaid = taxTaken(wallet, money.totalPaise, gstOf(money));
        await this.deps.walletService.post(tx, vendor.advertiserId, [
          {
            bucket: 'CASH',
            kind: 'BOOKING',
            amountPaise: -money.totalPaise,
            taxPaise: -taxPaid,
            entryKey: `pay:${b.id}:${String(b.editVersion)}`,
            bookingId: b.id,
            createdBy: vendor.userId,
          },
          {
            bucket: 'BONUS',
            kind: 'BOOKING',
            amountPaise: -money.bonusUsedPaise,
            entryKey: `pay-bonus:${b.id}:${String(b.editVersion)}`,
            bookingId: b.id,
            createdBy: vendor.userId,
          },
        ]);
        return this.completePayment(
          tx,
          b,
          advertiser,
          money,
          days,
          'WALLET',
          vendor.userId,
          vendor.requestId ?? b.id,
          { advanceTaxPaise: taxPaid },
        );
      });
      await this.scheduleSla(row);
      return { booking: toBookingView(row), checkout: null };
    }

    const opened = await this.deps.runInTransaction(async (tx) => {
      const b = await this.lockHeld(tx, vendor.advertiserId, id, true);
      const pending = await this.deps.paymentsService.pendingOfBooking(tx, b.id);
      if (pending !== null) return { booking: b, payment: pending };
      const advertiser = await this.deps.advertisersService.lockActive(tx, vendor.advertiserId);
      const wallet = await this.deps.walletService.lock(tx, vendor.advertiserId);
      const days = await this.deps.bookingsRepository.days(b.id, tx);
      const money = payingMoney(
        days,
        wallet.closedAt === null ? wallet : { cashPaise: 0n, bonusPaise: 0n },
        'RAZORPAY',
        advertiser.stateCode,
        this.deps.config.SELLER_STATE_CODE,
      );
      if (money.totalPaise < 100n)
        throw conflict('Nothing to pay by card: pay from the wallet', 'USE_WALLET');
      const expiresAt = new Date(Date.now() + PAYMENT_WINDOW_MS);
      const quote: PaymentQuote = {
        placementCode: b.placementCode as PricedCode,
        scopeKey: this.keyOf(b).scopeKey,
        seatMandals: b.seatMandals,
        rateCardId: b.rateCardId,
        days: days.map((d) => ({
          day: fromDateColumn(d.day),
          farePaise: d.farePaise.toString(),
          discountPaise: d.discountPaise.toString(),
          breakdown: d.breakdown,
        })),
        money: Object.fromEntries(
          Object.entries(money).map(([k, v]) => [k, (v as bigint).toString()]),
        ) as PaymentQuote['money'],
      };
      const payment = await this.deps.paymentsService.openBookingPayment(tx, {
        advertiserId: b.advertiserId,
        bookingId: b.id,
        bookingVersion: b.editVersion,
        quote: quote as unknown as Prisma.InputJsonObject,
        amountPaise: money.totalPaise,
        bonusReservedPaise: money.bonusUsedPaise,
        userId: vendor.userId,
        expiresAt,
      });
      await this.deps.walletService.post(tx, vendor.advertiserId, [
        {
          bucket: 'BONUS',
          kind: 'BOOKING',
          amountPaise: -money.bonusUsedPaise,
          entryKey: `reserve:${payment.id}`,
          paymentId: payment.id,
          bookingId: b.id,
          reason: 'RESERVED_FOR_PAYMENT',
          createdBy: vendor.userId,
        },
      ]);
      const booking = await this.deps.bookingsRepository.update(tx, b.id, {
        ...money,
        holdExpiresAt: new Date(expiresAt.getTime() + PAYMENT_GRACE_MS),
      });
      return { booking, payment };
    });
    const checkout = await this.deps.paymentsService.checkout(opened.payment);
    if (opened.booking.holdExpiresAt !== null)
      await this.deps.jobsRuntime.schedule(
        { name: 'hold-expire', data: { bookingId: id } },
        opened.booking.holdExpiresAt,
        id,
      );
    return { booking: toBookingView(opened.booking), checkout };
  }

  /** The Razorpay answer of a booking payment (applied at once when captured). */
  async verify(vendor: VendorActor, id: string, input: VerifyInput): Promise<BookingView> {
    await this.own(vendor.advertiserId, id);
    const payment = await this.deps.paymentsService.latestOfBooking(id);
    if (payment === null) throw new NotFoundError('Payment');
    await this.deps.paymentsService.verify(vendor.advertiserId, payment.id, input);
    return toBookingView(await this.own(vendor.advertiserId, id));
  }

  /**
   * A captured Razorpay booking payment (inside the payment's transaction, payment row locked).
   * Applied when the booking still matches what was paid: its hold (the normal case) or, after the
   * hold ended, the same seats taken again at the paid fares. Anything else → refund to source.
   */
  async applyPaymentCapture(tx: Tx, payment: PaymentRow, correlationId: string): Promise<string> {
    if (payment.bookingId === null) return 'BOOKING_GONE';
    const b = await this.deps.bookingsRepository.lock(tx, payment.bookingId);
    if (b === null) return 'BOOKING_GONE';
    if (b.editVersion !== payment.bookingVersion) return 'BOOKING_CHANGED';
    if (b.status !== 'HELD' && b.status !== 'DRAFT') return 'BOOKING_NOT_OPEN';
    const pending = await this.deps.paymentsService.pendingOfBooking(tx, b.id);
    if (pending !== null && pending.id !== payment.id) return 'ANOTHER_PAYMENT_OPEN';
    const advertiser = await this.deps.advertisersService.get(b.advertiserId);
    const quote = payment.quote as unknown as PaymentQuote;
    const money = Object.fromEntries(
      Object.entries(quote.money).map(([k, v]) => [k, BigInt(v)]),
    ) as unknown as Money;
    const days = quote.days.map((d) => ({
      day: d.day,
      farePaise: BigInt(d.farePaise),
      discountPaise: BigInt(d.discountPaise),
      breakdown: d.breakdown,
    }));

    if (payment.status !== 'PENDING') {
      // Late: the bonus went back when the payment failed; take it again or refund.
      const wallet = await this.deps.walletService.lock(tx, b.advertiserId);
      if (wallet.closedAt !== null) return 'WALLET_CLOSED';
      if (wallet.bonusPaise < money.bonusUsedPaise) return 'BONUS_SPENT';
      await this.deps.walletService.post(tx, b.advertiserId, [
        {
          bucket: 'BONUS',
          kind: 'BOOKING',
          amountPaise: -money.bonusUsedPaise,
          entryKey: `rereserve:${payment.id}`,
          paymentId: payment.id,
          bookingId: b.id,
          reason: 'LATE_CAPTURE',
          createdBy: null,
        },
      ]);
    }
    let held = b;
    if (b.status === 'DRAFT') {
      // Seats per day from the card in force (a lower number never hides seats already taken).
      const card = await this.deps.placementsService.cardInForce();
      if (card === null) return 'SEATS_TAKEN';
      try {
        await this.deps.seatsService.hold(
          tx,
          { placementCode: quote.placementCode, scopeKey: quote.scopeKey },
          quote.seatMandals,
          days.map((d) => d.day),
          card.config.placements[quote.placementCode].capacity,
        );
      } catch (err) {
        if (err instanceof ConflictError) return 'SEATS_TAKEN';
        throw err;
      }
      held = await this.deps.bookingsRepository.update(tx, b.id, {
        seatMandals: quote.seatMandals,
      });
    }
    await this.deps.bookingsRepository.replaceDays(
      tx,
      b.id,
      days.map((d) => ({
        day: toDateColumn(d.day),
        farePaise: d.farePaise,
        discountPaise: d.discountPaise,
        breakdown: d.breakdown as Prisma.InputJsonValue,
      })),
    );
    const dayRows = await this.deps.bookingsRepository.days(b.id, tx);
    await this.completePayment(
      tx,
      held,
      advertiser,
      money,
      dayRows,
      'RAZORPAY',
      null,
      correlationId,
      { advanceTaxPaise: 0n, rateCardId: quote.rateCardId },
    );
    return 'APPLIED';
  }

  /** Seats sold, slot-days SOLD, tax invoice, → PENDING_AUTHORIZATION. */
  private async completePayment(
    tx: Tx,
    b: BookingRow,
    advertiser: AdvertiserView,
    money: Money,
    days: readonly DayRow[],
    paidVia: PayMethod,
    actorId: string | null,
    correlationId: string,
    paid: { advanceTaxPaise: bigint; rateCardId?: string | null },
  ): Promise<BookingRow> {
    await this.sell(tx, b, days);
    await this.deps.bookingsRepository.setDaysStatus(tx, b.id, 'SOLD');
    const invoice = await this.issueInvoice(
      tx,
      b,
      advertiser,
      money,
      paid.advanceTaxPaise,
      days.length,
      actorId,
    );
    const creative =
      b.creativeId === null
        ? null
        : await this.deps.creativesService.lockForReview(tx, b.creativeId);
    const now = new Date();
    const slaDueAt = await this.slaDue('AUTHORIZATION', now);
    return this.transition(tx, b, 'PENDING_AUTHORIZATION', {
      action: 'PAID',
      gate: 'AUTHORIZATION',
      note: `${paidVia === 'WALLET' ? 'Ad wallet' : 'Razorpay'} · invoice ${invoice.number}`,
      actorId,
      correlationId,
      data: {
        ...money,
        paidVia,
        paidAt: new Date(),
        invoiceId: invoice.id,
        holdExpiresAt: null,
        creativeVersion: creative?.version ?? null,
        needsClinical: creative?.needsClinical ?? false,
        gateEnteredAt: now,
        slaDueAt,
        slaBreachedAt: null,
        ...(paid.rateCardId === undefined ? {} : { rateCardId: paid.rateCardId }),
      },
    });
  }

  /** The tax invoice of a booking's slot-days (payment, or a date change's new set). */
  async issueInvoice(
    tx: Tx,
    b: BookingRow,
    advertiser: AdvertiserView,
    money: Money,
    advanceTaxPaise: bigint,
    dayCount: number,
    actorId: string | null,
  ): Promise<{ id: string; number: string }> {
    const placement = (await this.deps.placementsService.listPlacements()).find(
      (p) => p.code === b.placementCode,
    );
    return this.deps.invoicesService.issueInvoice(tx, {
      advertiserId: b.advertiserId,
      bookingId: b.id,
      buyer: buyerOf(advertiser),
      lines: [
        {
          label: `${placement?.name ?? String(b.placementCode)} · ${String(b.seatMandals.length)} mandal(s) · ${b.bookingNo}`,
          quantity: dayCount,
          amountPaise: Number(money.subtotalPaise),
        },
      ],
      subtotalPaise: money.subtotalPaise,
      discountPaise: money.launchDiscountPaise + money.bonusUsedPaise,
      parts: {
        taxablePaise: money.taxablePaise,
        cgstPaise: money.cgstPaise,
        sgstPaise: money.sgstPaise,
        igstPaise: money.igstPaise,
      },
      advanceTaxPaise,
      createdBy: actorId,
    });
  }

  /** held → sold on every (mandal, day) of the booking. */
  private async sell(tx: Tx, b: BookingRow, days: readonly DayRow[]) {
    await this.deps.seatsService.move(
      tx,
      this.keyOf(b),
      b.seatMandals,
      days.map((d) => fromDateColumn(d.day)),
      'SELL',
    );
  }

  // ── Guards and the one transition ──

  async lockOwn(tx: Tx, advertiserId: string, id: string): Promise<BookingRow> {
    const b = await this.deps.bookingsRepository.lock(tx, id);
    if (b?.advertiserId !== advertiserId) throw notFound();
    return b;
  }

  private async lockHeld(
    tx: Tx,
    advertiserId: string,
    id: string,
    allowPending = false,
  ): Promise<BookingRow> {
    const b = await this.lockOwn(tx, advertiserId, id);
    if (b.status !== 'HELD')
      throw conflict('Hold the seats first', 'NOT_HELD', { status: b.status });
    if (b.holdExpiresAt === null || b.holdExpiresAt <= new Date())
      throw conflict('The seat hold has ended; hold again', 'HOLD_EXPIRED');
    if (!allowPending && (await this.deps.paymentsService.pendingOfBooking(tx, id)) !== null)
      throw conflict('A card payment for this booking is open', 'PAYMENT_IN_PROGRESS');
    return b;
  }

  /** DRAFT / HELD and no card payment open (its capture must find the booking as paid for). */
  private async guardEditable(tx: Tx, b: BookingRow): Promise<void> {
    if (b.status !== 'DRAFT' && b.status !== 'HELD')
      throw conflict('Only a draft or a held booking can be changed', 'NOT_EDITABLE', {
        status: b.status,
      });
    if ((await this.deps.paymentsService.pendingOfBooking(tx, b.id)) !== null)
      throw conflict('A card payment for this booking is open', 'PAYMENT_IN_PROGRESS');
  }

  /** The ONE status change: TRANSITIONS guard, timeline row and event, in the caller's tx. */
  async transition(
    tx: Tx,
    b: BookingRow,
    to: AdBookingStatus,
    step: TransitionStep,
  ): Promise<BookingRow> {
    if (!TRANSITIONS[b.status].includes(to))
      throw conflict(`A ${b.status} booking cannot become ${to}`, 'INVALID_TRANSITION');
    const row = await this.deps.bookingsRepository.update(tx, b.id, { ...step.data, status: to });
    await this.deps.bookingsRepository.addEvent(tx, {
      bookingId: b.id,
      action: step.action,
      fromStatus: b.status,
      toStatus: to,
      note: step.note ?? null,
      gate: step.gate ?? null,
      codes: step.codes ?? [],
      suggestedText: step.suggestedText ?? null,
      actorId: step.actorId,
    });
    await emitAdsEvent(
      tx,
      'ads.booking_status_changed.v1',
      {
        bookingId: b.id,
        bookingNo: b.bookingNo,
        advertiserId: b.advertiserId,
        placementCode: b.placementCode ?? '',
        from: b.status,
        to,
        codes: step.codes ?? [],
        gate: step.gate ?? null,
      },
      step.correlationId,
    );
    return row;
  }

  // ── Review gates (the reviews feature decides; this owns the row, seats and money) ──

  /** Creative problems of a booking (empty = it can hold, pay and go to review). */
  private async creativeProblems(b: BookingRow): Promise<string[]> {
    const creative =
      b.creativeId === null ? null : await this.deps.creativesService.find(b.creativeId);
    return this.deps.creativesService.problemsFor(creative, b);
  }

  /** When a gate's working-time SLA ends, from the rate card's review calendar. */
  async slaDue(gate: Gate, from: Date = new Date()): Promise<Date> {
    const card = await this.deps.placementsService.cardInForce();
    if (card === null) return addBusinessMinutes(from, DEFAULT_SLA[gate], null);
    return addBusinessMinutes(
      from,
      card.config.reviewSlaMinutes[SLA_KEY[gate]],
      calendarOf(card.config),
    );
  }

  /** One review decision on the locked booking (same TRANSITIONS table, timeline and event). */
  applyDecision(
    tx: Tx,
    b: BookingRow,
    to: AdBookingStatus,
    step: TransitionStep,
  ): Promise<BookingRow> {
    return this.transition(tx, b, to, step);
  }

  /** Everything still billed goes back and every seat is freed (rejected, auto-released). */
  async refundAll(
    tx: Tx,
    b: BookingRow,
    to: 'SOURCE' | 'WALLET',
    reason: string,
    actorId: string | null,
    correlationId: string,
  ): Promise<void> {
    await this.refund(tx, b, { share: 'REST', to, seats: 'ALL', reason, actorId, correlationId });
  }

  /**
   * The ONE money-back path of a booking (D-73 matrix): `share` of what is still invoiced comes
   * back with a credit note; cash to the card / UPI that paid (`SOURCE` + Razorpay) or else wallet
   * cash; the bonus part to the bonus bucket (never cash). Frees the seats of `seats` (all days,
   * some, or none). `key` makes the wallet entries unique per refund (default: the reason). The
   * caller holds the booking row lock. Returns what came back (null: nothing was invoiced).
   */
  async refund(
    tx: Tx,
    b: BookingRow,
    o: {
      share: 'REST' | { num: bigint; den: bigint };
      to: 'SOURCE' | 'WALLET';
      seats: 'ALL' | readonly string[];
      reason: string;
      key?: string;
      actorId: string | null;
      correlationId: string;
    },
  ): Promise<RefundParts | null> {
    const { invoicesService, walletService, paymentsService } = this.deps;
    const key = o.key ?? o.reason;
    await walletService.lock(tx, b.advertiserId);
    await this.releaseSeats(
      tx,
      b,
      'RELEASE_SOLD',
      o.seats === 'ALL' ? b.days.map(fromDateColumn) : o.seats,
    );
    if (b.invoiceId === null) return null;
    const billed = await invoicesService.lockInvoice(tx, b.invoiceId);
    const credited = await invoicesService.creditedParts(tx, b.invoiceId);
    const parts = refundParts({
      billed,
      credited,
      bonusUsedPaise: b.bonusUsedPaise,
      bonusRefundedPaise: b.bonusRefundedPaise,
      share: o.share,
      withBonus: true,
    });
    if (parts.totalPaise === 0n && parts.bonusPaise === 0n) return parts;
    // Paid from money that had its GST: it goes back into the wallet with that GST still paid.
    const taxBack = taxBackOf(parts, billed, credited);
    const note = await invoicesService.issueCreditNote(tx, {
      invoiceId: b.invoiceId,
      parts,
      advanceTaxPaise: taxBack,
      reason: `${b.bookingNo}: ${o.reason}`.slice(0, 500),
      createdBy: o.actorId,
    });
    const payment =
      o.to === 'SOURCE' && b.paidVia === 'RAZORPAY' && parts.totalPaise > 0n
        ? await paymentsService.capturedOfBooking(tx, b.id)
        : null;
    await walletService.post(tx, b.advertiserId, [
      {
        bucket: 'BONUS',
        kind: 'REFUND',
        amountPaise: parts.bonusPaise,
        entryKey: `refund-bonus:${b.id}:${key}`,
        bookingId: b.id,
        invoiceId: note?.id ?? null,
        reason: o.reason,
        createdBy: o.actorId,
      },
      {
        bucket: 'CASH',
        kind: 'REFUND',
        amountPaise: payment === null ? parts.totalPaise : 0n,
        taxPaise: taxBack,
        entryKey: `refund:${b.id}:${key}`,
        bookingId: b.id,
        invoiceId: note?.id ?? null,
        reason: o.reason,
        createdBy: o.actorId,
      },
    ]);
    if (payment !== null)
      await paymentsService.refundToSource(tx, {
        payment,
        amountPaise: parts.totalPaise,
        reason: o.reason,
        requestedBy: o.actorId,
        correlationId: o.correlationId,
        ...(note === null ? {} : { invoiceId: note.id }),
      });
    await this.addRefunded(
      tx,
      b,
      parts.totalPaise,
      parts.bonusPaise,
      'REFUNDED',
      o.actorId,
      `${o.reason}: ₹${rupees(parts.totalPaise)} to ${payment === null ? 'the ad wallet' : 'card / UPI'}${parts.bonusPaise > 0n ? ` + ₹${rupees(parts.bonusPaise)} bonus` : ''}`,
    );
    return parts;
  }

  /** The vendor fixed the creative of a RETURNED booking: back to content validation. */
  async resubmit(
    vendor: VendorActor,
    id: string,
    input: { creativeId?: string },
  ): Promise<BookingView> {
    const before = await this.own(vendor.advertiserId, id);
    const creativeId = input.creativeId ?? before.creativeId;
    const problems = await this.creativeProblems({ ...before, creativeId });
    if (problems.length > 0)
      throw conflict('Fix the creative first', 'CREATIVE_NOT_READY', { problems });
    const slaDueAt = await this.slaDue('VALIDATION');
    const row = await this.deps.runInTransaction(async (tx) => {
      const b = await this.lockOwn(tx, vendor.advertiserId, id);
      if (b.status !== 'RETURNED')
        throw conflict('Only a returned booking can be resubmitted', 'NOT_RETURNED', {
          status: b.status,
        });
      const c =
        creativeId === null ? null : await this.deps.creativesService.lockForReview(tx, creativeId);
      if (c?.status !== 'READY')
        throw conflict('Fix the creative first', 'CREATIVE_NOT_READY', {
          problems: ['CREATIVE_NOT_READY'],
        });
      if (c.id === b.creativeId && c.version === b.creativeVersion)
        throw conflict('Change the creative before resubmitting', 'CREATIVE_UNCHANGED');
      return this.transition(tx, b, 'PENDING_VALIDATION', {
        action: 'RESUBMITTED',
        actorId: vendor.userId,
        correlationId: vendor.requestId ?? b.id,
        gate: 'VALIDATION',
        data: {
          creativeId: c.id,
          creativeVersion: c.version,
          needsClinical: c.needsClinical,
          validatedBy: null,
          validatedAt: null,
          clinicalBy: null,
          clinicalAt: null,
          gateEnteredAt: new Date(),
          slaDueAt,
          slaBreachedAt: null,
        },
      });
    });
    await this.scheduleSla(row);
    return toBookingView(row);
  }

  /** The review queue of one gate, SLA order; the caller's own earlier decisions left out. */
  async reviewQueue(query: ReviewQueueQuery): Promise<Paginated<BookingView>> {
    const page = await this.deps.bookingsRepository.reviewQueue(query);
    return { ...page, items: page.items.map(toBookingView) };
  }

  /** D-76 #74: one review gate against the gate's SLA on the rate card in force (as slaDue). */
  async gateSla(gate: Gate, range: StatsRange): Promise<ApprovalSla> {
    const { gte, lt } = istRange(range);
    const [rows, card] = await Promise.all([
      this.deps.bookingsRepository.gateSlaRows(GATE_STATUS[gate], gte, lt),
      this.deps.placementsService.cardInForce(),
    ]);
    return card === null
      ? approvalSla(range, rows, DEFAULT_SLA[gate], null)
      : approvalSla(
          range,
          rows,
          card.config.reviewSlaMinutes[SLA_KEY[gate]],
          calendarOf(card.config),
        );
  }

  async queueCounts(): Promise<Record<Gate, { waiting: number; overdue: number }>> {
    const rows = await this.deps.bookingsRepository.queueCounts(new Date());
    const of = (gate: Gate) => {
      const row = rows.find((r) => r.status === GATE_STATUS[gate]);
      return { waiting: row?.waiting ?? 0, overdue: row?.overdue ?? 0 };
    };
    return {
      AUTHORIZATION: of('AUTHORIZATION'),
      VALIDATION: of('VALIDATION'),
      CLINICAL: of('CLINICAL'),
    };
  }

  creativeLocked(tx: Tx, creativeId: string): Promise<boolean> {
    return this.deps.bookingsRepository.creativeInUse(tx, creativeId);
  }

  /**
   * Delayed jobs of a booking in review: the SLA end and the auto-release at start − 24 h
   * (rule 20). The 15-minute sweep is the net for both.
   */
  async scheduleSla(b: BookingRow): Promise<void> {
    if (gateOf(b.status) === undefined && b.status !== 'RETURNED') return;
    if (b.slaDueAt !== null)
      await this.deps.jobsRuntime.schedule(
        { name: 'review-sla', data: { bookingId: b.id } },
        b.slaDueAt,
        b.id,
      );
    if (b.startDate !== null)
      await this.deps.jobsRuntime.schedule(
        { name: 'auto-release', data: { bookingId: b.id } },
        new Date(istMidnight(fromDateColumn(b.startDate)).getTime() - RELEASE_BEFORE_MS),
        b.id,
      );
  }

  /** Alert once when a review passes its SLA undecided (late / double firing: no-op). */
  async markSlaBreached(id: string): Promise<void> {
    await this.deps.runInTransaction(async (tx) => {
      const b = await this.deps.bookingsRepository.lock(tx, id);
      const gate = b === null ? undefined : gateOf(b.status);
      if (b === null || gate === undefined || b.slaDueAt === null) return;
      if (b.slaBreachedAt !== null || b.slaDueAt > new Date()) return;
      await this.deps.bookingsRepository.setSlaBreached(tx, id);
      await emitAdsEvent(
        tx,
        'ads.review_sla_breached.v1',
        { bookingId: b.id, bookingNo: b.bookingNo, gate, slaDueAt: b.slaDueAt.toISOString() },
        `sla:${b.id}`,
      );
    });
  }

  async slaSweep(): Promise<void> {
    for (const id of await this.deps.bookingsRepository.slaOverdue(new Date(), SWEEP_BATCH))
      await this.markSlaBreached(id);
  }

  // ── For other features (money requests, closing) ──

  countOpen(tx: Tx, advertiserId: string): Promise<number> {
    return this.deps.bookingsRepository.countOpen(tx, advertiserId);
  }

  liveOn(code: PricedCode, day: string) {
    return this.deps.bookingsRepository.liveOn(code, toDateColumn(day));
  }

  runningOn(day: string): Promise<string[]> {
    return this.deps.bookingsRepository.runningOn(toDateColumn(day));
  }

  servingOfVariant(variantIds: readonly string[]): Promise<string[]> {
    return this.deps.bookingsRepository.servingOfVariant(variantIds);
  }

  lock(tx: Tx, id: string): Promise<BookingRow | null> {
    return this.deps.bookingsRepository.lock(tx, id);
  }

  find(id: string): Promise<BookingRow | null> {
    return this.deps.bookingsRepository.find(id);
  }

  async addRefunded(
    tx: Tx,
    b: BookingRow,
    cashPaise: bigint,
    bonusPaise: bigint,
    action: string,
    actorId: string | null,
    note: string,
  ) {
    await this.deps.bookingsRepository.update(tx, b.id, {
      refundedPaise: { increment: cashPaise },
      bonusRefundedPaise: { increment: bonusPaise },
    });
    await this.deps.bookingsRepository.addEvent(tx, {
      bookingId: b.id,
      action,
      fromStatus: b.status,
      toStatus: b.status,
      note,
      actorId,
    });
  }
}

const dayRowOf = (d: PricedDay) => ({
  day: toDateColumn(d.day),
  farePaise: d.farePaise,
  discountPaise: d.discountPaise,
  breakdown: d.breakdown as unknown as Prisma.InputJsonObject,
  status: 'HELD' as const,
});

const toCampaignView = (c: CampaignRow) => ({ ...c, createdAt: c.createdAt.toISOString() });
