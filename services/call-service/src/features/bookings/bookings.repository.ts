import { ConflictError } from '@farmx/common/errors';
import { type Tx, prismaErrorCode, withPrismaErrors } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { LEAD_BOOKING_STATUSES } from './bookings.rules.js';

export type JsonValue = Prisma.JsonValue;
export type JsonInput = Prisma.InputJsonValue;
type Party = 'CUSTOMER' | 'EXPERT' | 'ADMIN' | 'SYSTEM';
type Status = Prisma.CallBookingCreateInput['status'];

const LIVE: Status[] = ['HELD', 'CONFIRMED', 'ACKNOWLEDGED', 'IN_PROGRESS'];

/** Columns of a lead / booking view (snapshots included; never the customer's contact). */
export const LEAD_SELECT = {
  id: true,
  code: true,
  customerUserId: true,
  farmId: true,
  productId: true,
  variantId: true,
  brandId: true,
  categoryId: true,
  expertId: true,
  vendorId: true,
  channel: true,
  language: true,
  territoryCode: true,
  startAt: true,
  endAt: true,
  status: true,
  intents: true,
  question: true,
  quantity: true,
  quantityUnit: true,
  timeframe: true,
  unitPrice: true,
  productSnapshot: true,
  farmSnapshot: true,
  leadScore: true,
  leadTier: true,
  leadScoreParts: true,
  needsAttention: true,
  attemptCount: true,
  ackDueAt: true,
  acknowledgedAt: true,
  slaBreachedAt: true,
  disposition: true,
  outcomeNote: true,
  attributedOrderId: true,
  disputeAcceptedAt: true,
  finalAt: true,
  version: true,
  createdAt: true,
} as const;
export type LeadRowDb = Prisma.CallBookingGetPayload<{ select: typeof LEAD_SELECT }>;

export interface LeadFilter {
  vendorId?: string;
  expertId?: string;
  status?: string;
  productId?: string;
  territory?: string;
  q?: string;
  slaBreached?: boolean;
  needsAttention?: boolean;
  /** createdAt window (funnel). */
  from?: Date;
  to?: Date;
  /** Slot window (day export, field calendar). */
  startFrom?: Date;
  startTo?: Date;
}

/** Postgres lock_not_available (FOR UPDATE NOWAIT), anywhere in the Prisma → adapter → pg error chain. */
const lockNotAvailable = (error: unknown): boolean => {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const e = current as { code?: unknown; originalCode?: unknown; cause?: unknown; meta?: { driverAdapterError?: unknown; code?: unknown } };
    if (e.originalCode === '55P03' || e.code === '55P03' || e.meta?.code === '55P03') return true;
    current = e.meta?.driverAdapterError ?? e.cause;
  }
  return false;
};

const NOWAIT_BUSY = (err: unknown): never => {
  if (lockNotAvailable(err)) throw new ConflictError('Someone else is changing this record; try again in a moment', { details: { reason: 'BUSY' } });
  throw err;
};

/** Only place that touches call bookings, their events / consents / attempts, assisted orders, disputes, digests. */
export class BookingsRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  // ── booking engine ──

  /** Live blocked ranges of these experts overlapping [from, to) (unexpired holds only). */
  busy(expertIds: readonly string[], from: Date, to: Date) {
    if (expertIds.length === 0) return Promise.resolve([]);
    return this.deps.db.callBooking.findMany({
      where: {
        expertId: { in: [...expertIds] },
        status: { in: LIVE },
        blockedStartAt: { lt: to },
        blockedEndAt: { gt: from },
        OR: [{ status: { not: 'HELD' } }, { holdExpiresAt: { gt: new Date() } }],
      },
      select: { expertId: true, blockedStartAt: true, blockedEndAt: true },
    });
  }

  /** Bookings per expert starting in [dayStart, dayEnd) that count towards maxPerDay. */
  async dayCounts(expertIds: readonly string[], dayStart: Date, dayEnd: Date, tx?: Tx): Promise<Map<string, number>> {
    if (expertIds.length === 0) return new Map();
    const rows = await (tx ?? this.deps.db).callBooking.groupBy({
      by: ['expertId'],
      where: {
        expertId: { in: [...expertIds] },
        startAt: { gte: dayStart, lt: dayEnd },
        OR: [{ status: { in: ['CONFIRMED', 'ACKNOWLEDGED', 'IN_PROGRESS', 'COMPLETED'] } }, { status: 'HELD', holdExpiresAt: { gt: new Date() } }],
      },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.expertId, r._count._all]));
  }

  /**
   * Flips stale holds to EXPIRED inside the hold transaction (the constraint's WHERE cannot use
   * now()): the caller's own, and any of the candidates' overlapping [from, to). Each flip writes an
   * event row. Returns the IST-agnostic start instants of the flipped rows (cache days to bump).
   */
  async expireStale(tx: Tx, customerUserId: string, expertIds: readonly string[], from: Date, to: Date): Promise<Date[]> {
    const rows = await tx.$queryRaw<{ startAt: Date }[]>`
      WITH flipped AS (
        UPDATE "call_bookings" SET "status" = 'EXPIRED', "updatedAt" = now(), "version" = "version" + 1
        WHERE "status" = 'HELD' AND "holdExpiresAt" <= now()
          AND ("customerUserId" = ${customerUserId}::uuid
            OR ("expertId" = ANY(${[...expertIds]}::uuid[]) AND "blockedStartAt" < ${to} AND "blockedEndAt" > ${from}))
        RETURNING "id", "startAt"
      ), ev AS (
        INSERT INTO "call_booking_events" ("id", "bookingId", "fromStatus", "toStatus", "actorType", "createdAt")
        SELECT gen_random_uuid(), "id", 'HELD', 'EXPIRED', 'SYSTEM', now() FROM flipped
      )
      SELECT "startAt" FROM flipped`;
    return rows.map((r) => r.startAt);
  }

  /** Releases the caller's live hold (one HELD per customer); returns the released start instants. */
  async releaseHolds(tx: Tx, customerUserId: string, onlyId?: string): Promise<Date[]> {
    const rows = await tx.$queryRaw<{ startAt: Date }[]>`
      WITH released AS (
        UPDATE "call_bookings" SET "status" = 'RELEASED', "updatedAt" = now(), "version" = "version" + 1
        WHERE "status" = 'HELD' AND "customerUserId" = ${customerUserId}::uuid
          AND (${onlyId ?? null}::uuid IS NULL OR "id" = ${onlyId ?? null}::uuid)
        RETURNING "id", "startAt"
      ), ev AS (
        INSERT INTO "call_booking_events" ("id", "bookingId", "fromStatus", "toStatus", "actorType", "actorId", "createdAt")
        SELECT gen_random_uuid(), "id", 'HELD', 'RELEASED', 'CUSTOMER', ${customerUserId}::uuid, now() FROM released
      )
      SELECT "startAt" FROM released`;
    return rows.map((r) => r.startAt);
  }

  /**
   * INSERT … ON CONFLICT DO NOTHING: the exclusion constraint (expert + blocked range) and the one-hold
   * partial unique are the arbiters. false = that expert is taken: the caller tries the next one.
   */
  async insertHold(
    tx: Tx,
    h: {
      id: string;
      customerUserId: string;
      farmId: string;
      productId: string;
      variantId: string | null;
      brandId: string | null;
      categoryId: string | null;
      expertId: string;
      channel: string;
      language: string;
      territoryCode: string | null;
      startAt: Date;
      endAt: Date;
      bufferBefore: number;
      bufferAfter: number;
      holdExpiresAt: Date;
    },
  ): Promise<boolean> {
    const blockedStart = new Date(h.startAt.getTime() - h.bufferBefore * 60_000);
    const blockedEnd = new Date(h.endAt.getTime() + h.bufferAfter * 60_000);
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO "call_bookings" ("id", "customerUserId", "farmId", "productId", "variantId", "brandId", "categoryId", "expertId", "channel", "language",
        "territoryCode", "startAt", "endAt", "blockedStartAt", "blockedEndAt", "bufferBeforeMin", "bufferAfterMin", "status", "holdExpiresAt",
        "intents", "quantity", "updatedAt")
      VALUES (${h.id}::uuid, ${h.customerUserId}::uuid, ${h.farmId}::uuid, ${h.productId}::uuid, ${h.variantId}::uuid, ${h.brandId}::uuid, ${h.categoryId}::uuid,
        ${h.expertId}::uuid, ${h.channel}::"CallChannel", ${h.language}, ${h.territoryCode}, ${h.startAt}, ${h.endAt}, ${blockedStart}, ${blockedEnd},
        ${h.bufferBefore}, ${h.bufferAfter}, 'HELD', ${h.holdExpiresAt}, ARRAY[]::varchar(40)[], 1, now())
      ON CONFLICT DO NOTHING
      RETURNING "id"`;
    if (rows.length === 0) return false;
    await tx.callBookingEvent.create({ data: { bookingId: h.id, toStatus: 'HELD', actorType: 'CUSTOMER', actorId: h.customerUserId } });
    return true;
  }

  /** The caller's booking row under FOR UPDATE (null = not theirs / unknown). */
  async lockOwn(tx: Tx, id: string, customerUserId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "call_bookings" WHERE "id" = ${id}::uuid AND "customerUserId" = ${customerUserId}::uuid FOR UPDATE`;
    if (rows.length === 0) return null;
    return tx.callBooking.findUnique({ where: { id }, select: { ...LEAD_SELECT, holdExpiresAt: true } });
  }

  async nextCode(tx: Tx): Promise<string> {
    const [row] = await tx.$queryRaw<{ n: bigint }[]>`SELECT nextval('call_booking_code_seq') AS n`;
    return `CALL-${String(new Date().getUTCFullYear())}-${String(row?.n ?? 0n).padStart(6, '0')}`;
  }

  update(tx: Tx, id: string, data: Prisma.CallBookingUncheckedUpdateInput) {
    return withPrismaErrors(() => tx.callBooking.update({ where: { id }, data: { ...data, version: { increment: 1 } }, select: LEAD_SELECT }));
  }

  addEvent(tx: Tx, e: { bookingId: string; fromStatus?: Status | null; toStatus: Status; kind?: string; actorType: Party; actorId?: string | null; note?: string | null }) {
    return tx.callBookingEvent.create({
      data: { bookingId: e.bookingId, fromStatus: e.fromStatus ?? null, toStatus: e.toStatus, kind: e.kind ?? null, actorType: e.actorType, actorId: e.actorId ?? null, note: e.note?.slice(0, 500) ?? null },
    });
  }

  addConsents(tx: Tx, bookingId: string, policyVersion: string, actorId: string, consents: { type: 'ROUTING' | 'SHARE_WITH_BRAND' | 'RECORDING'; granted: boolean }[]) {
    return tx.callConsent.createMany({ data: consents.map((c) => ({ bookingId, type: c.type, granted: c.granted, policyVersion, source: 'app', actorType: 'CUSTOMER' as const, actorId })) });
  }

  // ── customer reads ──

  async mine(customerUserId: string, page: { cursor?: string; limit: number }) {
    return this.deps.db.callBooking.findMany({
      where: { customerUserId, status: { notIn: ['HELD', 'EXPIRED', 'RELEASED'] } },
      orderBy: [{ startAt: 'desc' }, { id: 'desc' }],
      take: page.limit + 1,
      ...(page.cursor === undefined ? {} : { cursor: { id: page.cursor }, skip: 1 }),
      select: LEAD_SELECT,
    });
  }

  own(customerUserId: string, id: string) {
    return this.deps.db.callBooking.findFirst({ where: { id, customerUserId }, select: { ...LEAD_SELECT, holdExpiresAt: true } });
  }

  events(bookingId: string) {
    return this.deps.db.callBookingEvent.findMany({ where: { bookingId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 200, select: { fromStatus: true, toStatus: true, kind: true, actorType: true, actorId: true, note: true, createdAt: true } });
  }

  /** Latest grant / withdrawal per consent type. */
  async consents(bookingId: string): Promise<Record<string, boolean>> {
    const rows = await this.deps.db.callConsent.findMany({ where: { bookingId }, orderBy: { createdAt: 'asc' }, select: { type: true, granted: true } });
    return Object.fromEntries(rows.map((r) => [r.type, r.granted]));
  }

  // ── vendor leads ──

  private leadWhere(f: LeadFilter, now: Date): Prisma.CallBookingWhereInput {
    const statusWhere: Record<string, Prisma.CallBookingWhereInput> = {
      NEW: { status: 'CONFIRMED', slaBreachedAt: null },
      ESCALATED: { status: 'CONFIRMED', slaBreachedAt: { not: null } },
      BREACHING: { status: 'CONFIRMED', slaBreachedAt: null, ackDueAt: { lte: new Date(now.getTime() + 30 * 60_000) } },
      ACKNOWLEDGED: { status: { in: ['ACKNOWLEDGED', 'IN_PROGRESS'] }, NOT: { disposition: 'CONVERTED' } },
      CALL_DONE: { status: 'COMPLETED', NOT: { disposition: 'CONVERTED' }, disputeAcceptedAt: null },
      CONVERTED: { disposition: 'CONVERTED', disputeAcceptedAt: null },
      CLOSED: { OR: [{ status: { in: ['CANCELLED', 'RESCHEDULED', 'NO_SHOW', 'MISSED', 'CLOSED'] } }, { disputeAcceptedAt: { not: null } }] },
    };
    const q = f.q?.trim();
    return {
      status: { in: [...LEAD_BOOKING_STATUSES] },
      leadScore: { not: null },
      ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
      ...(f.expertId === undefined ? {} : { expertId: f.expertId }),
      ...(f.productId === undefined ? {} : { productId: f.productId }),
      ...(f.territory === undefined ? {} : { territoryCode: f.territory.toUpperCase() }),
      ...(f.slaBreached === undefined ? {} : f.slaBreached ? { slaBreachedAt: { not: null } } : { slaBreachedAt: null }),
      ...(f.needsAttention === undefined ? {} : { needsAttention: f.needsAttention }),
      ...(f.startFrom === undefined && f.startTo === undefined ? {} : { startAt: { ...(f.startFrom === undefined ? {} : { gte: f.startFrom }), ...(f.startTo === undefined ? {} : { lt: f.startTo }) } }),
      ...(f.from === undefined && f.to === undefined ? {} : { createdAt: { ...(f.from === undefined ? {} : { gte: f.from }), ...(f.to === undefined ? {} : { lt: f.to }) } }),
      AND: [
        ...(f.status === undefined ? [] : [statusWhere[f.status] ?? {}]),
        ...(q === undefined || q === '' ? [] : [{ OR: [{ code: { startsWith: q.toUpperCase() } }, { productSnapshot: { path: ['name'], string_contains: q } }] }]),
      ],
    };
  }

  /** D-79 P10 vendor home: leads not yet acknowledged (count + the most urgent by SLA). */
  openLeadCount(vendorId: string) {
    return this.deps.db.callBooking.count({ where: { vendorId, status: 'CONFIRMED', leadScore: { not: null } } });
  }

  leadsBySla(vendorId: string, take: number) {
    return this.deps.db.callBooking.findMany({
      where: { vendorId, status: 'CONFIRMED', leadScore: { not: null } },
      orderBy: [{ ackDueAt: 'asc' }, { id: 'asc' }],
      take,
      select: LEAD_SELECT,
    });
  }

  /** Lead queue: score desc, slot asc, id asc (keyset on the vendor index). */
  leadPage(f: LeadFilter, after: { s: number; t: string; i: string } | null, limit: number) {
    const now = new Date();
    const keyset: Prisma.CallBookingWhereInput[] =
      after === null
        ? []
        : [{ OR: [{ leadScore: { lt: after.s } }, { leadScore: after.s, startAt: { gt: new Date(after.t) } }, { leadScore: after.s, startAt: new Date(after.t), id: { gt: after.i } }] }];
    const where = this.leadWhere(f, now);
    return this.deps.db.callBooking.findMany({
      where: { ...where, AND: [...(where.AND as Prisma.CallBookingWhereInput[]), ...keyset] },
      orderBy: [{ leadScore: 'desc' }, { startAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      select: LEAD_SELECT,
    });
  }

  /** Newest first (admin desk, export, funnel windows), ≤ `take`. */
  leadsByDate(f: LeadFilter, take: number, cursor?: string) {
    return this.deps.db.callBooking.findMany({
      where: this.leadWhere(f, new Date()),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
      select: LEAD_SELECT,
    });
  }

  lead(id: string, vendorId?: string) {
    return this.deps.db.callBooking.findFirst({ where: { id, status: { in: [...LEAD_BOOKING_STATUSES] }, ...(vendorId === undefined ? {} : { vendorId }) }, select: LEAD_SELECT });
  }

  /** FOR UPDATE NOWAIT on a lead of this vendor (409 BUSY when another write holds it); null = not theirs. */
  async lockLead(tx: Tx, id: string, vendorId?: string): Promise<LeadRowDb | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "call_bookings" WHERE "id" = ${id}::uuid AND (${vendorId ?? null}::uuid IS NULL OR "vendorId" = ${vendorId ?? null}::uuid)
        AND "status" <> 'HELD' FOR UPDATE NOWAIT`.catch(NOWAIT_BUSY);
    return rows.length === 0 ? null : tx.callBooking.findUnique({ where: { id }, select: LEAD_SELECT });
  }

  /** True when another live booking of this expert overlaps the range (checked under the expert lock). */
  async expertBusy(tx: Tx, expertId: string, blockedStart: Date, blockedEnd: Date, exceptId: string): Promise<boolean> {
    const n = await tx.callBooking.count({
      where: {
        expertId,
        id: { not: exceptId },
        status: { in: LIVE },
        blockedStartAt: { lt: blockedEnd },
        blockedEndAt: { gt: blockedStart },
        OR: [{ status: { not: 'HELD' } }, { holdExpiresAt: { gt: new Date() } }],
      },
    });
    return n > 0;
  }

  blockedRange(tx: Tx, id: string) {
    return tx.callBooking.findUniqueOrThrow({ where: { id }, select: { blockedStartAt: true, blockedEndAt: true } });
  }

  /** Open bookings of an expert overlapping [from, to) (leave reroute), ≤ 500. */
  upcomingOf(tx: Tx, expertId: string, from: Date, to: Date) {
    return tx.callBooking.findMany({
      where: { expertId, status: { in: ['CONFIRMED', 'ACKNOWLEDGED'] }, blockedStartAt: { lt: to }, blockedEndAt: { gt: from } },
      orderBy: { startAt: 'asc' },
      take: 500,
      select: { id: true, status: true, startAt: true, channel: true, language: true, territoryCode: true, blockedStartAt: true, blockedEndAt: true },
    });
  }

  /** Bookings of these experts in [from, to) for the week grid (no customer data). */
  weekBookings(expertIds: readonly string[], from: Date, to: Date) {
    if (expertIds.length === 0) return Promise.resolve([]);
    return this.deps.db.callBooking.findMany({
      where: { expertId: { in: [...expertIds] }, status: { in: ['CONFIRMED', 'ACKNOWLEDGED', 'IN_PROGRESS', 'COMPLETED'] }, startAt: { gte: from, lt: to } },
      orderBy: { startAt: 'asc' },
      take: 2_000,
      select: { id: true, code: true, expertId: true, channel: true, startAt: true, endAt: true },
    });
  }

  // ── attempts (manual calls) ──

  lastAttempt(bookingId: string) {
    return this.deps.db.callAttempt.findFirst({ where: { bookingId }, orderBy: { attemptNo: 'desc' }, select: { id: true, attemptNo: true, result: true, startedAt: true, endedAt: true } });
  }

  /** The open attempt, or a new one (`created`) numbered after the last. */
  async openAttempt(tx: Tx, bookingId: string, userId: string) {
    const last = await tx.callAttempt.findFirst({ where: { bookingId }, orderBy: { attemptNo: 'desc' }, select: { id: true, attemptNo: true, endedAt: true, startedAt: true, result: true } });
    if (last !== null && last.endedAt === null) return { ...last, created: false };
    const row = await tx.callAttempt.create({
      data: { bookingId, attemptNo: (last?.attemptNo ?? 0) + 1, startedAt: new Date(), startedByUserId: userId },
      select: { id: true, attemptNo: true, endedAt: true, startedAt: true, result: true },
    });
    return { ...row, created: true };
  }

  /** The attempt still open on a lead (call not closed yet), else null. */
  openAttemptOf(tx: Tx, bookingId: string) {
    return tx.callAttempt.findFirst({ where: { bookingId, endedAt: null }, select: { id: true } });
  }

  closeAttempt(tx: Tx, id: string, result: 'CONNECTED' | 'NO_ANSWER', side: Party | null) {
    return tx.callAttempt.update({ where: { id }, data: { endedAt: new Date(), result, side } });
  }

  // ── SLA ──

  /** Leads past their ack deadline that are not yet flagged (sweep), ≤ 200. */
  slaOverdue(now: Date) {
    return this.deps.db.callBooking.findMany({ where: { status: 'CONFIRMED', slaBreachedAt: null, ackDueAt: { lte: now } }, orderBy: { ackDueAt: 'asc' }, take: 200, select: { id: true } });
  }

  // ── assisted orders ──

  openAssisted(tx: Tx, bookingId: string) {
    return tx.callAssistedOrder.findFirst({ where: { bookingId, status: { in: ['DRAFT', 'OTP_SENT'] } } });
  }

  createAssisted(tx: Tx, data: Prisma.CallAssistedOrderUncheckedCreateInput) {
    return withPrismaErrors(() => tx.callAssistedOrder.create({ data }));
  }

  updateAssisted(tx: Tx, id: string, data: Prisma.CallAssistedOrderUncheckedUpdateInput) {
    return tx.callAssistedOrder.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  async lockAssisted(tx: Tx, id: string, vendorId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "call_assisted_orders" WHERE "id" = ${id}::uuid AND "vendorId" = ${vendorId}::uuid FOR UPDATE NOWAIT`.catch(NOWAIT_BUSY);
    return rows.length === 0 ? null : tx.callAssistedOrder.findUnique({ where: { id } });
  }

  assistedOf(vendorId: string, id: string) {
    return this.deps.db.callAssistedOrder.findFirst({ where: { id, vendorId } });
  }

  assistedByExpert(expertId: string, page: { cursor?: string; limit: number }) {
    return this.deps.db.callAssistedOrder.findMany({
      where: { expertId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: page.limit + 1,
      ...(page.cursor === undefined ? {} : { cursor: { id: page.cursor }, skip: 1 }),
    });
  }

  // ── disputes ──

  createDispute(tx: Tx, data: Prisma.CallLeadDisputeUncheckedCreateInput) {
    return tx.callLeadDispute.create({ data }).catch((err: unknown) => {
      if (prismaErrorCode(err) === 'P2002') throw new ConflictError('This lead already has an open dispute', { details: { reason: 'DISPUTE_OPEN' } });
      throw err;
    });
  }

  disputes(where: Prisma.CallLeadDisputeWhereInput, page: { cursor?: string; limit: number }) {
    return this.deps.db.callLeadDispute.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: page.limit + 1,
      ...(page.cursor === undefined ? {} : { cursor: { id: page.cursor }, skip: 1 }),
    });
  }

  async lockDispute(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "call_lead_disputes" WHERE "id" = ${id}::uuid FOR UPDATE NOWAIT`.catch(NOWAIT_BUSY);
    return rows.length === 0 ? null : tx.callLeadDispute.findUnique({ where: { id } });
  }

  updateDispute(tx: Tx, id: string, data: Prisma.CallLeadDisputeUncheckedUpdateInput) {
    return tx.callLeadDispute.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  // ── digest ──

  setDigest(userId: string, vendorId: string, enabled: boolean) {
    return this.deps.db.callLeadDigest.upsert({ where: { userId_vendorId: { userId, vendorId } }, create: { userId, vendorId, enabled }, update: { enabled }, select: { enabled: true, updatedAt: true } });
  }

  digestOf(userId: string, vendorId: string) {
    return this.deps.db.callLeadDigest.findUnique({ where: { userId_vendorId: { userId, vendorId } }, select: { enabled: true } });
  }

  /** Subscribers grouped by vendor (≤ 5,000 rows a run). */
  digestSubscribers() {
    return this.deps.db.callLeadDigest.findMany({ where: { enabled: true }, orderBy: [{ vendorId: 'asc' }], take: 5_000, select: { userId: true, vendorId: true } });
  }

  /** Open lead counts per vendor for the digest: new, breached, today's slots. */
  async digestCounts(vendorIds: readonly string[], dayStart: Date, dayEnd: Date) {
    if (vendorIds.length === 0) return [];
    return this.deps.db.$queryRaw<{ vendorId: string; open: bigint; breached: bigint; today: bigint }[]>`
      SELECT "vendorId",
        COUNT(*) FILTER (WHERE "status" = 'CONFIRMED') AS "open",
        COUNT(*) FILTER (WHERE "status" = 'CONFIRMED' AND "slaBreachedAt" IS NOT NULL) AS "breached",
        COUNT(*) FILTER (WHERE "startAt" >= ${dayStart} AND "startAt" < ${dayEnd}) AS "today"
      FROM "call_bookings"
      WHERE "vendorId" = ANY(${[...vendorIds]}::uuid[]) AND "status" IN ('CONFIRMED', 'ACKNOWLEDGED', 'IN_PROGRESS')
      GROUP BY "vendorId"`;
  }

  // ── funnel (one vendor, one month) ──

  async funnel(vendorId: string, from: Date, to: Date, f: { expertId?: string; productId?: string; territory?: string }) {
    const where = this.leadWhere({ vendorId, from, to, ...(f.expertId === undefined ? {} : { expertId: f.expertId }), ...(f.productId === undefined ? {} : { productId: f.productId }), ...(f.territory === undefined ? {} : { territory: f.territory }) }, new Date());
    const [byRep, byDisposition, byChannel, called] = await Promise.all([
      this.deps.db.callBooking.groupBy({ by: ['expertId'], where, _count: { _all: true } }),
      this.deps.db.callBooking.groupBy({ by: ['disposition'], where: { ...where, disposition: { not: null } }, _count: { _all: true } }),
      this.deps.db.callBooking.groupBy({ by: ['channel'], where, _count: { _all: true } }),
      this.deps.db.callBooking.findMany({ where, select: { expertId: true, acknowledgedAt: true, ackDueAt: true, disposition: true, attemptCount: true, disputeAcceptedAt: true }, take: 20_000 }),
    ]);
    return { byRep, byDisposition, byChannel, rows: called };
  }

  // ── admin SLA board ──

  async slaBoard(now: Date, from: Date) {
    return this.deps.db.$queryRaw<{ vendorId: string | null; open: bigint; dueSoon: bigint; breached: bigint; acked: bigint; ackedInSla: bigint }[]>`
      SELECT "vendorId",
        COUNT(*) FILTER (WHERE "status" = 'CONFIRMED') AS "open",
        COUNT(*) FILTER (WHERE "status" = 'CONFIRMED' AND "slaBreachedAt" IS NULL AND "ackDueAt" <= ${new Date(now.getTime() + 30 * 60_000)}) AS "dueSoon",
        COUNT(*) FILTER (WHERE "status" = 'CONFIRMED' AND "slaBreachedAt" IS NOT NULL) AS "breached",
        COUNT(*) FILTER (WHERE "acknowledgedAt" IS NOT NULL) AS "acked",
        COUNT(*) FILTER (WHERE "acknowledgedAt" IS NOT NULL AND "acknowledgedAt" <= "ackDueAt") AS "ackedInSla"
      FROM "call_bookings"
      WHERE "createdAt" >= ${from} AND "status" NOT IN ('HELD', 'EXPIRED', 'RELEASED') AND "disputeAcceptedAt" IS NULL
      GROUP BY "vendorId"
      ORDER BY COUNT(*) FILTER (WHERE "slaBreachedAt" IS NOT NULL AND "status" = 'CONFIRMED') DESC
      LIMIT 200`;
  }
}
