import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import {
  LIVE_RTC,
  type RtcMode,
  type RtcParticipantState,
  type RtcSessionStatus,
  UNANSWERED,
} from './rtc.types.js';

export type RtcSessionRow = NonNullable<Awaited<ReturnType<RtcRepository['byId']>>>;
export type RtcParticipantRow = Awaited<ReturnType<RtcRepository['participantsOf']>>[number];

const LIVE_PARTICIPANT: RtcParticipantState[] = ['RINGING', 'JOINED'];

/** `vet_rtc_sessions`, `vet_rtc_participants` and the Agora webhook log. */
export class RtcRepository {
  constructor(private readonly deps: { db: Database }) {}

  private on(tx?: Tx) {
    return tx ?? this.deps.db;
  }

  /** Every write of a consult's calls runs under this lock (two taps, glare, webhooks). */
  async lockConsult(tx: Tx, consultationId: string): Promise<void> {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${`vet-rtc:${consultationId}`}, 0))`;
  }

  byId(id: string, tx?: Tx) {
    return this.on(tx).rtcSession.findUnique({ where: { id } });
  }

  byChannel(channel: string) {
    return this.deps.db.rtcSession.findUnique({ where: { channel } });
  }

  liveOfConsult(consultationId: string, tx?: Tx) {
    return this.on(tx).rtcSession.findFirst({
      where: { consultationId, status: { in: [...LIVE_RTC] } },
    });
  }

  /** Ended calls of many consults (vet app call log). */
  forConsults(ids: readonly string[]) {
    return ids.length === 0
      ? Promise.resolve([])
      : this.deps.db.rtcSession.findMany({
          where: { consultationId: { in: [...ids] }, status: { notIn: [...LIVE_RTC] } },
          orderBy: { createdAt: 'asc' },
        });
  }

  byIds(ids: readonly string[], tx?: Tx) {
    return ids.length === 0
      ? Promise.resolve([])
      : this.on(tx).rtcSession.findMany({ where: { id: { in: [...ids] } } });
  }

  /** Unanswered rings per mode by one caller in one consult. */
  async unanswered(consultationId: string, callerUserId: string, tx?: Tx) {
    const rows = await this.on(tx).rtcSession.groupBy({
      by: ['mode'],
      where: { consultationId, callerUserId, status: { in: [...UNANSWERED] } },
      _count: { _all: true },
    });
    const out: Record<RtcMode, number> = { VOICE: 0, VIDEO: 0 };
    for (const r of rows) out[r.mode] = r._count._all;
    return out;
  }

  createSession(tx: Tx, data: Prisma.RtcSessionUncheckedCreateInput) {
    return tx.rtcSession.create({ data });
  }

  /**
   * Insert participants; a row that would break a unique index (the user is already ringing or
   * talking elsewhere) is skipped, so the transaction stays usable. Returns how many went in.
   */
  async addParticipants(tx: Tx, rows: Prisma.RtcParticipantCreateManyInput[]): Promise<number> {
    const n = await tx.rtcParticipant.createMany({ data: rows, skipDuplicates: true });
    return n.count;
  }

  participantsOf(sessionId: string, tx?: Tx) {
    return this.on(tx).rtcParticipant.findMany({ where: { sessionId } });
  }

  participantsOfSessions(sessionIds: readonly string[]) {
    return sessionIds.length === 0
      ? Promise.resolve([])
      : this.deps.db.rtcParticipant.findMany({ where: { sessionId: { in: [...sessionIds] } } });
  }

  /** The user's live call row (partial unique index: at most one). */
  liveParticipantOf(userId: string, tx?: Tx) {
    return this.on(tx).rtcParticipant.findFirst({
      where: { userId, state: { in: LIVE_PARTICIPANT } },
    });
  }

  /** Rings waiting for this user (sync after a reconnect). */
  ringingFor(userId: string) {
    return this.deps.db.rtcParticipant.findMany({ where: { userId, state: 'RINGING' } });
  }

  /** Conditional move (null when the status changed meanwhile). */
  async advance(
    tx: Tx,
    id: string,
    from: RtcSessionStatus,
    data: Prisma.RtcSessionUncheckedUpdateInput,
  ): Promise<boolean> {
    const n = await tx.rtcSession.updateMany({ where: { id, status: from }, data });
    return n.count === 1;
  }

  updateParticipant(tx: Tx, id: string, data: Prisma.RtcParticipantUncheckedUpdateInput) {
    return tx.rtcParticipant.update({ where: { id }, data });
  }

  /** Client report of the caller's own row (no transaction needed: one row, last write wins). */
  async report(
    sessionId: string,
    userId: string,
    data: Prisma.RtcParticipantUncheckedUpdateInput,
  ): Promise<boolean> {
    const n = await this.deps.db.rtcParticipant.updateMany({ where: { sessionId, userId }, data });
    return n.count === 1;
  }

  leaveAll(tx: Tx, sessionId: string, at: Date) {
    return tx.rtcParticipant.updateMany({
      where: { sessionId, state: { in: LIVE_PARTICIPANT } },
      data: { state: 'LEFT', leftAt: at },
    });
  }

  /** One row per noticeId; false = a repeat delivery (ON CONFLICT DO NOTHING keeps the tx usable). */
  async recordWebhook(
    tx: Tx,
    e: { noticeId: string; eventType: number; channel: string; payload: Prisma.InputJsonValue },
  ): Promise<boolean> {
    const n = await tx.rtcWebhookEvent.createMany({ data: [e], skipDuplicates: true });
    return n.count === 1;
  }

  /** Safety sweep: rings past their time, and calls to check for heartbeats. */
  sweepCandidates(ringBefore: Date, connectedBefore: Date) {
    return this.deps.db.rtcSession.findMany({
      where: {
        OR: [
          { status: 'RINGING', ringExpiresAt: { lt: ringBefore } },
          { status: 'CONNECTED', answeredAt: { lt: connectedBefore } },
        ],
      },
      take: 200,
    });
  }

  // ── admin ──

  adminList(q: { live: boolean; cursor?: string; take: number }) {
    return this.deps.db.rtcSession.findMany({
      where: q.live ? { status: { in: [...LIVE_RTC] } } : {},
      orderBy: { id: 'desc' },
      take: q.take + 1,
      ...(q.cursor === undefined ? {} : { cursor: { id: q.cursor }, skip: 1 }),
    });
  }

  async adminStats(from: Date, to: Date) {
    const where = { createdAt: { gte: from, lt: to } };
    const [byStatus, connected, reports] = await Promise.all([
      this.deps.db.rtcSession.groupBy({
        by: ['mode', 'status'],
        where,
        _count: { _all: true },
      }),
      this.deps.db.rtcSession.aggregate({
        where: { ...where, status: 'ENDED', connectedSec: { gt: 0 } },
        _avg: { connectedSec: true },
        _sum: { connectedSec: true },
      }),
      this.deps.db.$queryRaw<{ failures: bigint; fallbacks: bigint; setupMs: number | null }[]>`
        SELECT COALESCE(SUM(p."joinFailures"), 0) AS failures,
               COUNT(*) FILTER (WHERE p."pstnFallback") AS fallbacks,
               AVG(p."setupMs")::float AS "setupMs"
        FROM "vet_rtc_participants" p
        JOIN "vet_rtc_sessions" s ON s."id" = p."sessionId"
        WHERE s."createdAt" >= ${from} AND s."createdAt" < ${to}`,
    ]);
    return { byStatus, connected, report: reports[0] };
  }
}
