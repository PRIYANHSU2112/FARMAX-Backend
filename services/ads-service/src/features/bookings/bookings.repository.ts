import { type AdBookingDayStatus, type AdBookingStatus, Prisma } from '@farmx/database/client';
import type { SlaRow } from '@farmx/common/metrics';
import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, toPage, withPrismaErrors } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { CREATIVE_FROZEN, OPEN_STATUSES } from './bookings.types.js';
import type { BookingListQuery, ReviewQueueQuery } from './bookings.types.js';

export type { AdBookingStatus, AdDestination, AdObjective, Prisma } from '@farmx/database/client';

/** Spend of one booking in one IST week (vendor reports). Net of GST; booked excludes refunded bookings. */
export interface SpendRow {
  bookingId: string;
  campaignId: string;
  placementCode: string | null;
  seatMandals: string[];
  week: string;
  spentPaise: bigint;
  bookedPaise: bigint;
  creditedDays: number;
  creditedPaise: bigint;
}

/** Health / insights filters (admin): one vendor, placement or objective. */
export interface InsightFilter {
  advertiserId?: string;
  placementCode?: string;
  objective?: string;
}

const REFUNDED = Prisma.sql`('CANCELLED', 'REJECTED', 'RELEASED')`;
/** Net fare share of a day after launch discount and bonus, before GST (same split as refunds). */
const DAY_TAXABLE = Prisma.sql`(d."farePaise" - d."discountPaise") * b."taxablePaise" / NULLIF(t.net, 0)`;
const filtersOf = (f: InsightFilter) =>
  Prisma.sql`${f.advertiserId === undefined ? Prisma.empty : Prisma.sql`AND b."advertiserId" = ${f.advertiserId}::uuid`}
    ${f.placementCode === undefined ? Prisma.empty : Prisma.sql`AND b."placementCode"::text = ${f.placementCode}`}
    ${f.objective === undefined ? Prisma.empty : Prisma.sql`AND b."objective"::text = ${f.objective}`}`;

const BOOKING = {
  id: true,
  bookingNo: true,
  advertiserId: true,
  campaignId: true,
  objective: true,
  productId: true,
  variantId: true,
  categoryId: true,
  brandId: true,
  territoryCodes: true,
  mandalKeys: true,
  pinCodes: true,
  ageBands: true,
  productionTypes: true,
  includeB2c: true,
  seatMandals: true,
  audienceFarms: true,
  placementCode: true,
  days: true,
  startDate: true,
  endDate: true,
  creativeId: true,
  creativeVersion: true,
  needsClinical: true,
  destination: true,
  status: true,
  statusReason: true,
  holdExpiresAt: true,
  gateEnteredAt: true,
  slaDueAt: true,
  slaBreachedAt: true,
  authorizedBy: true,
  authorizedAt: true,
  validatedBy: true,
  validatedAt: true,
  clinicalBy: true,
  clinicalAt: true,
  returnCodes: true,
  returnCount: true,
  pauseCauses: true,
  pausedFrom: true,
  conditions: true,
  serveNodeIds: true,
  liveAt: true,
  completedAt: true,
  cancelledAt: true,
  dateChangeUsed: true,
  results: true,
  resultsFinalAt: true,
  makeGoodOf: true,
  rateCardId: true,
  subtotalPaise: true,
  launchDiscountPaise: true,
  bonusUsedPaise: true,
  taxablePaise: true,
  cgstPaise: true,
  sgstPaise: true,
  igstPaise: true,
  totalPaise: true,
  paidVia: true,
  paidAt: true,
  invoiceId: true,
  refundedPaise: true,
  bonusRefundedPaise: true,
  editVersion: true,
  createdBy: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type BookingRow = Prisma.AdBookingGetPayload<{ select: typeof BOOKING }>;

const DAY = {
  day: true,
  farePaise: true,
  discountPaise: true,
  breakdown: true,
  status: true,
  downMinutes: true,
  creditedAt: true,
  recognisedPaise: true,
} as const;

export type DayRow = Prisma.AdBookingDayGetPayload<{ select: typeof DAY }>;

const EVENT = {
  id: true,
  action: true,
  fromStatus: true,
  toStatus: true,
  note: true,
  gate: true,
  codes: true,
  suggestedText: true,
  actorId: true,
  at: true,
} as const;

export type EventRow = Prisma.AdBookingEventGetPayload<{ select: typeof EVENT }>;

const CAMPAIGN = {
  id: true,
  advertiserId: true,
  name: true,
  objective: true,
  createdBy: true,
  createdAt: true,
} as const;

export type CampaignRow = Prisma.AdCampaignGetPayload<{ select: typeof CAMPAIGN }>;

/** What the serve API needs of a LIVE booking. */
const SERVE = {
  id: true,
  advertiserId: true,
  objective: true,
  productId: true,
  variantId: true,
  brandId: true,
  categoryId: true,
  seatMandals: true,
  ageBands: true,
  productionTypes: true,
  includeB2c: true,
  destination: true,
  creativeId: true,
  placementCode: true,
} as const;

export type ServeRow = Prisma.AdBookingGetPayload<{ select: typeof SERVE }>;

const SERVING_STATUSES = ['SCHEDULED', 'LIVE', 'PAUSED'] as const;

/** ad_bookings + their slot-day fares and timeline, and ad_campaigns. */
export class BookingsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }
  /** D-79 #109: bookings of one advertiser that depend on a licence now (waiting, scheduled, live, paused), per category. */
  async liveByCategory(
    advertiserId: string,
    categoryIds: readonly string[],
  ): Promise<Map<string, number>> {
    const rows = await this.db.adBooking.groupBy({
      by: ['categoryId'],
      where: {
        advertiserId,
        categoryId: { in: [...categoryIds] },
        status: {
          in: [
            'PENDING_AUTHORIZATION',
            'PENDING_VALIDATION',
            'PENDING_CLINICAL',
            'SCHEDULED',
            'LIVE',
            'PAUSED',
          ],
        },
      },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.categoryId ?? '', r._count._all]));
  }

  /**
   * D-76 #74: one review gate, from the timeline: entered = a move INTO the gate's status in the
   * dates, decided = the first move out of it after that; plus bookings still waiting that entered
   * before the dates.
   */
  gateSlaRows(status: AdBookingStatus, gte: Date, lt: Date): Promise<SlaRow[]> {
    return withPrismaErrors(
      () => this.db.$queryRaw<SlaRow[]>`
      SELECT e."at" AS "enteredAt",
        (SELECT MIN(x."at") FROM "ad_booking_events" x
          WHERE x."bookingId" = e."bookingId" AND x."at" >= e."at"
            AND x."fromStatus" = e."toStatus" AND x."toStatus" <> e."toStatus") AS "decidedAt"
      FROM "ad_booking_events" e
      WHERE e."toStatus" = ${status}::"AdBookingStatus"
        AND e."fromStatus" IS DISTINCT FROM e."toStatus"
        AND e."at" >= ${gte} AND e."at" < ${lt}
      UNION ALL
      SELECT b."gateEnteredAt", NULL FROM "ad_bookings" b
      WHERE b."status" = ${status}::"AdBookingStatus" AND b."gateEnteredAt" < ${gte}`,
    );
  }

  /** AD-26-0318: year of the booking + the booking sequence. */
  async nextNumber(tx: Tx): Promise<number> {
    const rows = await tx.$queryRaw<{ n: bigint }[]>`SELECT nextval('ad_booking_no_seq') AS "n"`;
    return Number(rows[0]?.n ?? 0n);
  }

  create(tx: Tx, data: Prisma.AdBookingUncheckedCreateInput): Promise<BookingRow> {
    return tx.adBooking.create({ data, select: BOOKING });
  }

  find(id: string, tx: Tx | Cradle['db'] = this.db): Promise<BookingRow | null> {
    return tx.adBooking.findUnique({ where: { id }, select: BOOKING });
  }

  async lock(tx: Tx, id: string): Promise<BookingRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "ad_bookings" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.find(id, tx);
  }

  update(tx: Tx, id: string, data: Prisma.AdBookingUncheckedUpdateInput): Promise<BookingRow> {
    return tx.adBooking.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: BOOKING,
    });
  }

  async remove(tx: Tx, id: string): Promise<void> {
    await tx.adBooking.delete({ where: { id } });
  }

  days(bookingId: string, tx: Tx | Cradle['db'] = this.db): Promise<DayRow[]> {
    return tx.adBookingDay.findMany({ where: { bookingId }, select: DAY, orderBy: { day: 'asc' } });
  }

  async replaceDays(
    tx: Tx,
    bookingId: string,
    rows: Omit<Prisma.AdBookingDayCreateManyInput, 'bookingId'>[],
  ): Promise<void> {
    await tx.adBookingDay.deleteMany({ where: { bookingId } });
    if (rows.length > 0)
      await tx.adBookingDay.createMany({ data: rows.map((r) => ({ ...r, bookingId })) });
  }

  async setDaysStatus(tx: Tx, bookingId: string, status: AdBookingDayStatus): Promise<void> {
    await tx.adBookingDay.updateMany({ where: { bookingId }, data: { status } });
  }

  async addEvent(tx: Tx, data: Prisma.AdBookingEventUncheckedCreateInput): Promise<void> {
    await tx.adBookingEvent.create({ data });
  }

  events(bookingId: string): Promise<EventRow[]> {
    return withPrismaErrors(() =>
      this.db.adBookingEvent.findMany({
        where: { bookingId },
        select: EVENT,
        orderBy: { at: 'asc' },
        take: 200,
      }),
    );
  }

  /** Newest first: an advertiser's bookings (vendor) or all of them (admin, index createdAt). */
  async list(query: BookingListQuery): Promise<Paginated<BookingRow>> {
    const rows = await withPrismaErrors(() =>
      this.db.adBooking.findMany({
        where: {
          ...(query.advertiserId === undefined ? {} : { advertiserId: query.advertiserId }),
          ...(query.status === undefined ? {} : { status: query.status }),
          ...(query.campaignId === undefined ? {} : { campaignId: query.campaignId }),
          ...(query.placementCode === undefined ? {} : { placementCode: query.placementCode }),
        },
        select: BOOKING,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...cursorArgs(query),
      }),
    );
    return toPage(rows, query.limit);
  }

  countOpen(tx: Tx, advertiserId: string): Promise<number> {
    return tx.adBooking.count({ where: { advertiserId, status: { in: [...OPEN_STATUSES] } } });
  }

  /** A booking with this creative is in review or running (its creative is frozen). */
  async creativeInUse(tx: Tx, creativeId: string): Promise<boolean> {
    const n = await tx.adBooking.count({
      where: { creativeId, status: { in: [...CREATIVE_FROZEN] } },
    });
    return n > 0;
  }

  /**
   * One review gate in SLA order (index status, slaDueAt, id). `hideActor`: bookings where the
   * caller already decided an earlier gate (separation of duties) are left out.
   */
  async reviewQueue(query: ReviewQueueQuery): Promise<Paginated<BookingRow>> {
    const rows = await withPrismaErrors(() =>
      this.db.adBooking.findMany({
        where: {
          status: query.status,
          ...(query.hideActor === undefined
            ? {}
            : {
                AND: [
                  { OR: [{ authorizedBy: null }, { authorizedBy: { not: query.hideActor } }] },
                  { OR: [{ validatedBy: null }, { validatedBy: { not: query.hideActor } }] },
                ],
              }),
        },
        select: BOOKING,
        orderBy: [{ slaDueAt: 'asc' }, { id: 'asc' }],
        ...cursorArgs(query),
      }),
    );
    return toPage(rows, query.limit);
  }

  /** Waiting and overdue per review status (index status, slaDueAt, id). */
  async queueCounts(now: Date): Promise<{ status: string; waiting: number; overdue: number }[]> {
    return this.db.$queryRaw<{ status: string; waiting: number; overdue: number }[]>`
      SELECT "status"::text AS "status", count(*)::int AS "waiting",
             count(*) FILTER (WHERE "slaDueAt" < ${now})::int AS "overdue"
      FROM "ad_bookings"
      WHERE "status" IN ('PENDING_AUTHORIZATION', 'PENDING_VALIDATION', 'PENDING_CLINICAL')
      GROUP BY "status"`;
  }

  /** The SLA alert went out (no version bump: a reviewer's open decision stays valid). */
  async setSlaBreached(tx: Tx, id: string): Promise<void> {
    await tx.adBooking.update({ where: { id }, data: { slaBreachedAt: new Date() } });
  }

  /** Reviews past their SLA with no alert yet. */
  async slaOverdue(now: Date, limit: number): Promise<string[]> {
    const rows = await this.db.adBooking.findMany({
      where: {
        status: { in: ['PENDING_AUTHORIZATION', 'PENDING_VALIDATION', 'PENDING_CLINICAL'] },
        slaDueAt: { lt: now },
        slaBreachedAt: null,
      },
      select: { id: true },
      orderBy: { slaDueAt: 'asc' },
      take: limit,
    });
    return rows.map((r) => r.id);
  }

  /** LIVE bookings of a placement on an IST day (the serving index; few rows, status first). */
  liveOn(code: NonNullable<ServeRow['placementCode']>, day: Date): Promise<ServeRow[]> {
    return withPrismaErrors(() =>
      this.db.adBooking.findMany({
        where: { status: 'LIVE', placementCode: code, days: { has: day } },
        select: SERVE,
        orderBy: { id: 'asc' },
        take: 1000,
      }),
    );
  }

  /** Ids of SCHEDULED / LIVE / PAUSED bookings that run on `day` (day-open, day-close). */
  async runningOn(day: Date): Promise<string[]> {
    const rows = await this.db.adBooking.findMany({
      where: { status: { in: [...SERVING_STATUSES] }, days: { has: day } },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: 5000,
    });
    return rows.map((r) => r.id);
  }

  /** Serving bookings of a pack (stock, recall or sale state changed). */
  async servingOfVariant(variantIds: readonly string[]): Promise<string[]> {
    const rows = await this.db.adBooking.findMany({
      where: { status: { in: [...SERVING_STATUSES] }, variantId: { in: [...variantIds] } },
      select: { id: true },
      take: 1000,
    });
    return rows.map((r) => r.id);
  }

  /** Paid but not approved by the start − 24 h (auto-release, rule 20). */
  async releaseDue(startBy: Date, limit: number): Promise<string[]> {
    const rows = await this.db.adBooking.findMany({
      where: {
        status: {
          in: ['PENDING_AUTHORIZATION', 'PENDING_VALIDATION', 'PENDING_CLINICAL', 'RETURNED'],
        },
        startDate: { lte: startBy },
      },
      select: { id: true },
      orderBy: { startDate: 'asc' },
      take: limit,
    });
    return rows.map((r) => r.id);
  }

  /** COMPLETED with results still provisional and the replay window over (partial index). */
  async settleDue(endBy: Date, limit: number): Promise<string[]> {
    const rows = await this.db.adBooking.findMany({
      where: { status: 'COMPLETED', resultsFinalAt: null, endDate: { lte: endBy } },
      select: { id: true },
      orderBy: { endDate: 'asc' },
      take: limit,
    });
    return rows.map((r) => r.id);
  }

  /** Serving-cause changes of a booking in [from, to), plus the last one before `from`. */
  async causeChanges(
    bookingId: string,
    actions: readonly string[],
    from: Date,
    to: Date,
  ): Promise<{ before: string[]; changes: { at: Date; causes: string[] }[] }> {
    const [last, rows] = await Promise.all([
      this.db.adBookingEvent.findFirst({
        where: { bookingId, action: { in: [...actions] }, at: { lt: from } },
        select: { codes: true },
        orderBy: { at: 'desc' },
      }),
      this.db.adBookingEvent.findMany({
        where: { bookingId, action: { in: [...actions] }, at: { gte: from, lt: to } },
        select: { at: true, codes: true },
        orderBy: { at: 'asc' },
      }),
    ]);
    return {
      before: last?.codes ?? [],
      changes: rows.map((r) => ({ at: r.at, causes: r.codes })),
    };
  }

  async updateDay(
    tx: Tx,
    bookingId: string,
    day: Date,
    data: Prisma.AdBookingDayUncheckedUpdateInput,
  ): Promise<void> {
    await tx.adBookingDay.update({ where: { bookingId_day: { bookingId, day } }, data });
  }

  /** The accounting feed reads bookings by `updatedAt`: tell it that a day was closed (D-84). */
  async touch(tx: Tx, id: string): Promise<void> {
    await tx.adBooking.updateMany({ where: { id }, data: { updatedAt: new Date() } });
  }

  /** HELD past the hold (partial index ad_bookings_hold_open_idx). */
  async heldExpired(before: Date, limit: number): Promise<string[]> {
    const rows = await this.db.adBooking.findMany({
      where: { status: 'HELD', holdExpiresAt: { lt: before } },
      select: { id: true },
      orderBy: { holdExpiresAt: 'asc' },
      take: limit,
    });
    return rows.map((r) => r.id);
  }

  /** The last audiences an advertiser booked (index advertiserId, createdAt, id). */
  recentAudiences(advertiserId: string, take: number) {
    return withPrismaErrors(() =>
      this.db.adBooking.findMany({
        where: { advertiserId, audienceFarms: { not: null } },
        select: {
          id: true,
          territoryCodes: true,
          mandalKeys: true,
          pinCodes: true,
          ageBands: true,
          productionTypes: true,
          includeB2c: true,
          audienceFarms: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take,
      }),
    );
  }

  createCampaign(tx: Tx, data: Prisma.AdCampaignUncheckedCreateInput): Promise<CampaignRow> {
    return tx.adCampaign.create({ data, select: CAMPAIGN });
  }

  findCampaign(id: string, tx: Tx | Cradle['db'] = this.db): Promise<CampaignRow | null> {
    return tx.adCampaign.findUnique({ where: { id }, select: CAMPAIGN });
  }

  async campaigns(
    advertiserId: string,
    query: { cursor?: string; limit: number },
  ): Promise<Paginated<CampaignRow>> {
    const rows = await withPrismaErrors(() =>
      this.db.adCampaign.findMany({
        where: { advertiserId },
        select: CAMPAIGN,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...cursorArgs(query),
      }),
    );
    return toPage(rows, query.limit);
  }

  /** D-79 P10 vendor home: bookings serving now. */
  liveCount(advertiserId: string): Promise<number> {
    return withPrismaErrors(() =>
      this.db.adBooking.count({ where: { advertiserId, status: 'LIVE' } }),
    );
  }

  /** D-79 P10 vendor search: own campaigns whose name starts with the text (≤ 5). */
  searchCampaigns(
    advertiserId: string,
    q: string,
  ): Promise<{ id: string; name: string; objective: string; createdAt: Date }[]> {
    return withPrismaErrors(() =>
      this.db.adCampaign.findMany({
        where: { advertiserId, name: { startsWith: q, mode: 'insensitive' } },
        select: { id: true, name: true, objective: true, createdAt: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 5,
      }),
    );
  }

  // ── Reports (vendor performance, admin stats and insights) ──

  /** Paid (or make-good) bookings of an advertiser (or these ids): spend per IST week of days in [from, to]. */
  spend(
    where: { advertiserId: string; campaignId?: string } | { bookingIds: readonly string[] },
    from: string,
    to: string,
  ): Promise<SpendRow[]> {
    const scope =
      'bookingIds' in where
        ? Prisma.sql`b."id" = ANY(${where.bookingIds}::uuid[])`
        : Prisma.sql`b."advertiserId" = ${where.advertiserId}::uuid ${
            where.campaignId === undefined
              ? Prisma.empty
              : Prisma.sql`AND b."campaignId" = ${where.campaignId}::uuid`
          }`;
    return withPrismaErrors(
      () => this.db.$queryRaw<SpendRow[]>`
      SELECT b."id" AS "bookingId", b."campaignId", b."placementCode"::text AS "placementCode",
             b."seatMandals", to_char(date_trunc('week', d."day"), 'YYYY-MM-DD') AS "week",
             coalesce(sum(d."recognisedPaise"), 0)::bigint AS "spentPaise",
             coalesce(sum(${DAY_TAXABLE}) FILTER (WHERE b."status" NOT IN ${REFUNDED}), 0)::bigint AS "bookedPaise",
             (count(*) FILTER (WHERE d."creditedAt" IS NOT NULL))::int AS "creditedDays",
             coalesce(sum(${DAY_TAXABLE}) FILTER (WHERE d."creditedAt" IS NOT NULL), 0)::bigint AS "creditedPaise"
      FROM "ad_bookings" b
      JOIN LATERAL (SELECT sum("farePaise" - "discountPaise") AS net FROM "ad_booking_days"
                    WHERE "bookingId" = b."id") t ON true
      JOIN "ad_booking_days" d ON d."bookingId" = b."id" AND d."day" BETWEEN ${from}::date AND ${to}::date
      WHERE ${scope} AND (b."paidAt" IS NOT NULL OR b."makeGoodOf" IS NOT NULL)
      GROUP BY b."id", 5`,
    );
  }

  /** Spend so far of every booking of these campaigns (index campaignId). */
  campaignSpend(campaignIds: readonly string[]) {
    if (campaignIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(
      () => this.db.$queryRaw<
        { bookingId: string; campaignId: string; status: string; spentPaise: bigint }[]
      >`
      SELECT b."id" AS "bookingId", b."campaignId", b."status"::text AS "status",
             coalesce(sum(d."recognisedPaise"), 0)::bigint AS "spentPaise"
      FROM "ad_bookings" b LEFT JOIN "ad_booking_days" d ON d."bookingId" = b."id"
      WHERE b."campaignId" = ANY(${campaignIds}::uuid[])
      GROUP BY b."id"`,
    );
  }

  /** Bookings per status (vendor overview; index advertiserId, createdAt, id). */
  statusCounts(advertiserId: string) {
    return withPrismaErrors(
      () => this.db.$queryRaw<{ status: string; n: number }[]>`
      SELECT "status"::text AS "status", count(*)::int AS "n" FROM "ad_bookings"
      WHERE "advertiserId" = ${advertiserId}::uuid GROUP BY 1`,
    );
  }

  /** Bookings created in [from, to) per status, with paid and refunded money (index createdAt, status). */
  createdStats(from: Date, to: Date) {
    return withPrismaErrors(
      () => this.db.$queryRaw<
        { status: string; n: number; paidPaise: bigint; refundedPaise: bigint }[]
      >`
      SELECT "status"::text AS "status", count(*)::int AS "n",
             coalesce(sum("totalPaise") FILTER (WHERE "paidAt" IS NOT NULL), 0)::bigint AS "paidPaise",
             coalesce(sum("refundedPaise"), 0)::bigint AS "refundedPaise"
      FROM "ad_bookings" WHERE "createdAt" >= ${from} AND "createdAt" < ${to}
      GROUP BY 1`,
    );
  }

  /**
   * Recognised revenue of sold slot-days in [from, to] per week, advertiser and placement, and in
   * all (grouping sets; index day, status). `yield` = average fare ÷ reach base.
   */
  revenue(from: string, to: string) {
    return withPrismaErrors(
      () => this.db.$queryRaw<
        {
          by: string;
          key: string;
          recognisedPaise: bigint;
          soldDays: number;
          yield: number | null;
        }[]
      >`
      SELECT CASE WHEN GROUPING(w.week) = 0 THEN 'week' WHEN GROUPING(b."advertiserId") = 0 THEN 'advertiser'
                  WHEN GROUPING(b."placementCode") = 0 THEN 'placement' ELSE 'all' END AS "by",
             CASE WHEN GROUPING(w.week) = 0 THEN w.week WHEN GROUPING(b."advertiserId") = 0 THEN b."advertiserId"::text
                  WHEN GROUPING(b."placementCode") = 0 THEN b."placementCode"::text ELSE '' END AS "key",
             sum(d."recognisedPaise")::bigint AS "recognisedPaise", count(*)::int AS "soldDays",
             (avg(d."farePaise"::numeric / NULLIF((d."breakdown"->>'reachBase')::numeric * 100, 0))
               FILTER (WHERE d."farePaise" > 0))::float8 AS "yield"
      FROM "ad_booking_days" d JOIN "ad_bookings" b ON b."id" = d."bookingId"
      CROSS JOIN LATERAL (SELECT to_char(date_trunc('week', d."day"), 'YYYY-MM-DD') AS week) w
      WHERE d."day" BETWEEN ${from}::date AND ${to}::date AND d."status" = 'SOLD'
      GROUP BY GROUPING SETS ((w.week), (b."advertiserId"), (b."placementCode"), ())`,
    );
  }

  /** Bookings with sold days in [from, to] and their advertiser (vendor ROAS). */
  soldBookings(from: string, to: string) {
    return withPrismaErrors(
      () => this.db.$queryRaw<{ id: string; advertiserId: string }[]>`
      SELECT DISTINCT b."id", b."advertiserId"
      FROM "ad_booking_days" d JOIN "ad_bookings" b ON b."id" = d."bookingId"
      WHERE d."day" BETWEEN ${from}::date AND ${to}::date AND d."status" = 'SOLD'`,
    );
  }

  /** Advertisers who paid a booking in the 30 / 60 days before `to`, and repeat bookers (≥ 2 in 60). */
  async activity(to: Date) {
    const day = 86_400_000;
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<{ active: number; booked: number; repeat: number }[]>`
      SELECT count(*) FILTER (WHERE recent)::int AS "active", count(*)::int AS "booked",
             count(*) FILTER (WHERE n >= 2)::int AS "repeat"
      FROM (SELECT "advertiserId", count(*) AS n, bool_or("paidAt" >= ${new Date(to.getTime() - 30 * day)}) AS recent
            FROM "ad_bookings"
            WHERE "createdAt" >= ${new Date(to.getTime() - 120 * day)} AND "makeGoodOf" IS NULL
              AND "paidAt" >= ${new Date(to.getTime() - 60 * day)} AND "paidAt" < ${to}
            GROUP BY 1) a`,
    );
    return rows[0] ?? { active: 0, booked: 0, repeat: 0 };
  }

  /** Segments (placement, category, mandal) sought by ≥ 4 advertisers in [from, to] (auction readiness). */
  auctionSegments(from: string, to: string) {
    return withPrismaErrors(
      () => this.db.$queryRaw<
        {
          placementCode: string;
          categoryId: string | null;
          mandalKey: string;
          advertisers: number;
        }[]
      >`
      SELECT b."placementCode"::text AS "placementCode", b."categoryId", m AS "mandalKey",
             count(DISTINCT b."advertiserId")::int AS "advertisers"
      FROM "ad_bookings" b CROSS JOIN LATERAL unnest(b."seatMandals") m
      WHERE b."id" IN (SELECT DISTINCT "bookingId" FROM "ad_booking_days"
                       WHERE "day" BETWEEN ${from}::date AND ${to}::date)
        AND b."makeGoodOf" IS NULL AND b."placementCode" IS NOT NULL
      GROUP BY 1, 2, 3 HAVING count(DISTINCT b."advertiserId") >= 4
      ORDER BY 4 DESC LIMIT 50`,
    );
  }

  /** Booking funnel and review speed of bookings started in [from, to) (index createdAt, status). */
  async cohort(from: Date, to: Date, f: InsightFilter) {
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<
        {
          started: number;
          audienceValid: number;
          held: number;
          holdExpired: number;
          creative: number;
          paid: number;
          live: number;
          approved: number;
          firstPass: number;
          slaMet: number;
          autoReleased: number;
          clinical: number;
          approvalSeconds: number | null;
          liveSeconds: number | null;
          creativeIds: string[];
        }[]
      >`
      SELECT count(*)::int AS "started",
             (count(*) FILTER (WHERE cardinality(b."seatMandals") > 0))::int AS "audienceValid",
             (count(*) FILTER (WHERE EXISTS (SELECT 1 FROM "ad_booking_events" e
                WHERE e."bookingId" = b."id" AND e."action" = 'HELD')))::int AS "held",
             (count(*) FILTER (WHERE EXISTS (SELECT 1 FROM "ad_booking_events" e
                WHERE e."bookingId" = b."id" AND e."action" = 'HOLD_EXPIRED')))::int AS "holdExpired",
             (count(*) FILTER (WHERE b."creativeId" IS NOT NULL))::int AS "creative",
             (count(*) FILTER (WHERE b."paidAt" IS NOT NULL))::int AS "paid",
             (count(*) FILTER (WHERE b."liveAt" IS NOT NULL))::int AS "live",
             (count(*) FILTER (WHERE b."validatedAt" IS NOT NULL))::int AS "approved",
             (count(*) FILTER (WHERE b."validatedAt" IS NOT NULL AND b."returnCount" = 0))::int AS "firstPass",
             (count(*) FILTER (WHERE b."validatedAt" IS NOT NULL AND b."slaBreachedAt" IS NULL))::int AS "slaMet",
             (count(*) FILTER (WHERE EXISTS (SELECT 1 FROM "ad_booking_events" e
                WHERE e."bookingId" = b."id" AND e."action" = 'AUTO_RELEASED')))::int AS "autoReleased",
             (count(*) FILTER (WHERE b."needsClinical" AND b."paidAt" IS NOT NULL))::int AS "clinical",
             (percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM coalesce(b."clinicalAt", b."validatedAt") - b."paidAt"))
               FILTER (WHERE b."validatedAt" IS NOT NULL AND b."paidAt" IS NOT NULL))::float8 AS "approvalSeconds",
             (percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM b."liveAt" - b."paidAt"))
               FILTER (WHERE b."liveAt" IS NOT NULL AND b."paidAt" IS NOT NULL))::float8 AS "liveSeconds",
             coalesce(array_agg(DISTINCT b."creativeId") FILTER (WHERE b."creativeId" IS NOT NULL), '{}')::text[] AS "creativeIds"
      FROM "ad_bookings" b
      WHERE b."createdAt" >= ${from} AND b."createdAt" < ${to} AND b."makeGoodOf" IS NULL ${filtersOf(f)}`,
    );
    const r = rows[0];
    if (r === undefined) throw new Error('cohort: no row');
    return r;
  }

  /** Review decisions, returns by code and Clinical Lead escalations in [from, to) (index at, toStatus). */
  async reviewEvents(from: Date, to: Date, f: InsightFilter) {
    const where = Prisma.sql`e."at" >= ${from} AND e."at" < ${to} ${filtersOf(f)}`;
    const [totals, codes] = await Promise.all([
      withPrismaErrors(
        () => this.db.$queryRaw<{ decisions: number; returns: number; escalations: number }[]>`
        SELECT (count(*) FILTER (WHERE e."gate" IN ('VALIDATION', 'CLINICAL')))::int AS "decisions",
               (count(*) FILTER (WHERE e."toStatus" = 'RETURNED'))::int AS "returns",
               (count(*) FILTER (WHERE e."action" = 'SENT_TO_CLINICAL'))::int AS "escalations"
        FROM "ad_booking_events" e JOIN "ad_bookings" b ON b."id" = e."bookingId" WHERE ${where}`,
      ),
      withPrismaErrors(
        () => this.db.$queryRaw<{ code: string; n: number }[]>`
        SELECT c AS "code", count(*)::int AS "n"
        FROM "ad_booking_events" e JOIN "ad_bookings" b ON b."id" = e."bookingId"
        CROSS JOIN LATERAL unnest(e."codes") c
        WHERE e."toStatus" = 'RETURNED' AND ${where}
        GROUP BY 1 ORDER BY 2 DESC LIMIT 12`,
      ),
    ]);
    return { ...(totals[0] ?? { decisions: 0, returns: 0, escalations: 0 }), codes };
  }

  /** Minutes stopped per pause cause over days in [from, to] (day-close; index day, status). */
  pauseMinutes(from: string, to: string, f: InsightFilter) {
    return withPrismaErrors(
      () => this.db.$queryRaw<{ cause: string; minutes: number }[]>`
      SELECT j.k AS "cause", sum(j.v::int)::int AS "minutes"
      FROM "ad_booking_days" d JOIN "ad_bookings" b ON b."id" = d."bookingId"
      CROSS JOIN LATERAL jsonb_each_text(d."downMinutes"->'byCause') AS j(k, v)
      WHERE d."day" BETWEEN ${from}::date AND ${to}::date AND d."downMinutes" IS NOT NULL ${filtersOf(f)}
      GROUP BY 1 ORDER BY 2 DESC`,
    );
  }

  /** Paid (or make-good) bookings serving at some point in [from, to], newest first (Ad Results). */
  async servedPage(query: {
    from: string;
    to: string;
    advertiserId?: string;
    placementCode?: string;
    cursor?: string;
    limit: number;
  }): Promise<Paginated<BookingRow>> {
    const rows = await withPrismaErrors(() =>
      this.db.adBooking.findMany({
        where: {
          startDate: { lte: new Date(`${query.to}T00:00:00Z`) },
          endDate: { gte: new Date(`${query.from}T00:00:00Z`) },
          OR: [{ paidAt: { not: null } }, { makeGoodOf: { not: null } }],
          ...(query.advertiserId === undefined ? {} : { advertiserId: query.advertiserId }),
          ...(query.placementCode === undefined
            ? {}
            : { placementCode: query.placementCode as BookingRow['placementCode'] & string }),
        },
        select: BOOKING,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...cursorArgs(query),
      }),
    );
    return toPage(rows, query.limit);
  }
}
