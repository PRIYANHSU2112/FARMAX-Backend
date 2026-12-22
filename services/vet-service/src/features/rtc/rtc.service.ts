import { AppError, ErrorCode, NotFoundError, ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import { VET_EVENTS } from '@farmx/infra/events';
import { type Redis, vetKeys } from '@farmx/infra/redis';
import Joi from 'joi';

import { emitVetEvent } from '../../adapters/events.js';
import type { FarmClient } from '../../adapters/farm-client.js';
import type { VetMetrics } from '../../adapters/metrics.js';
import type { NotificationClient } from '../../adapters/notification-client.js';
import type { RtcTimers } from '../../adapters/rtc-timers.js';
import {
  type RtcProvider,
  mediaKeys,
  newChannel,
  newUid,
  verifyAgoraSignature,
} from '../../adapters/rtc.js';
import type { VetConfig } from '../../config/index.js';
import type { Farmer, Staff } from '../../middleware/guards.js';
import { conflict } from '../../middleware/http.js';
import type { ChatService } from '../chat/index.js';
import type { ConsultationsService } from '../consultations/index.js';
import { type Push, type RealtimeService, rooms } from '../realtime/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetsService } from '../vets/index.js';
import type { RtcParticipantRow, RtcRepository, RtcSessionRow } from './rtc.repository.js';
import {
  AGORA_CHANNEL_DESTROY,
  AGORA_JOIN,
  AGORA_LEAVE,
  CALLABLE_CONSULT,
  HEARTBEAT_TTL_SECONDS,
  LIVE_RTC,
  type RtcEnd,
  type RtcMode,
  type RtcViewer,
  UNANSWERED,
} from './rtc.types.js';

/** The consult fields a call needs (the full row of the consultations feature). */
interface CallableConsult {
  id: string;
  status: string;
  mode: string;
  vetId: string | null;
  farmId: string;
  farmerUserId: string;
  slotStart: Date | null;
}

/** The vet app / farmer app caller, resolved per route. */
export type Who = { kind: 'vet'; staff: Staff } | { kind: 'farmer'; farmer: Farmer };

type PeerApp = 'VET' | 'INTERNAL' | 'CUSTOMER';
interface Peer {
  userId: string;
  role: 'FARMER' | 'VET';
  app: PeerApp;
}
interface Names {
  vetName: string;
  farmerName: string;
  farmName: string;
}

const STALE_MS = HEARTBEAT_TTL_SECONDS * 1000;

const webhookSchema = Joi.object({
  noticeId: Joi.string().max(80).required(),
  eventType: Joi.number().integer().required(),
  payload: Joi.object({
    channelName: Joi.string().max(40).required(),
    uid: Joi.number().integer(),
    ts: Joi.number().integer(),
  })
    .unknown(true)
    .required(),
}).unknown(true);

interface AgoraNotice {
  noticeId: string;
  eventType: number;
  payload: { channelName: string; uid?: number; ts?: number };
}

/**
 * In-app VOICE / VIDEO calls on Agora (D-81 P4): the consult's farmer and its vet only.
 * ring → RINGING (socket `call.ring` + urgent push + a 45 s delayed job) → join by the callee →
 * CONNECTED → leave / webhook → ENDED. Unanswered rings (MISSED, DECLINED, BUSY) count per caller
 * per mode against maxCallAttempts. The database keeps one live call per consult and per user
 * (partial unique indexes); a stale row (no heartbeat) is cleared before it can block. Every write
 * of a consult's calls runs under one advisory lock; status moves are conditional (forward only).
 * Lock order is consult row → session row everywhere (touchVetActivity runs before session writes).
 */
export class RtcService {
  constructor(
    private readonly deps: {
      rtcRepository: RtcRepository;
      runInTransaction: RunInTransaction;
      consultationsService: ConsultationsService;
      settingsService: SettingsService;
      vetsService: VetsService;
      farmClient: FarmClient;
      chatService: ChatService;
      realtimeService: RealtimeService;
      rtc: RtcProvider | null;
      rtcTimers: RtcTimers;
      notificationClient: NotificationClient;
      redis: Redis;
      metrics: VetMetrics;
      config: Readonly<VetConfig>;
      logger: Logger;
    },
  ) {}

  private get repo() {
    return this.deps.rtcRepository;
  }

  // ── calls (vet app + farmer app) ──

  /** POST …/consultations/{id}/rtc/ring {mode}: start a call (or join the live one: glare). */
  async ring(who: Who, consultationId: string, mode: RtcMode) {
    const rtc = this.provider();
    const { me, c } = await this.access(who, consultationId);
    if (c.mode === 'CHAT') throw conflict('NOT_A_CALL_CONSULT', 'This is a chat consultation');
    if (mode === 'VIDEO' && c.mode !== 'VIDEO')
      throw conflict('VIDEO_NOT_BOOKED', 'Video calls need a video consultation');
    const s = await this.deps.settingsService.snapshot();
    const now = new Date();
    this.requireCallable(c, s.rtcJoinEarlyMinutes, now);
    const peer = await this.peerOf(c, me);
    const names = await this.namesOf(c);
    const out = await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockConsult(tx, c.id);
      const live = await this.repo.liveOfConsult(c.id, tx);
      if (live !== null) {
        const mine = (await this.repo.participantsOf(live.id, tx)).find(
          (p) => p.userId === me.userId,
        );
        if (mine === undefined)
          throw conflict('CALL_IN_PROGRESS', 'Another call is live for this consultation');
        if (live.status === 'RINGING' && live.calleeUserId === me.userId)
          return {
            kind: 'answered' as const,
            session: await this.answer(tx, live, mine, now),
            uid: mine.uid,
          };
        if (mine.state === 'LEFT') await this.rejoin(tx, mine, now);
        return { kind: 'existing' as const, session: live, uid: mine.uid };
      }
      const used = await this.repo.unanswered(c.id, me.userId, tx);
      if (used[mode] >= s.maxCallAttempts)
        throw conflict(
          'CALL_ATTEMPTS_USED',
          `All ${String(s.maxCallAttempts)} ${mode.toLowerCase()} call attempts were used; continue in chat`,
          { mode, attemptsLeft: this.left(used, s.maxCallAttempts) },
        );
      if ((await this.clearIfStale(tx, me.userId, now)) !== null)
        throw conflict('ALREADY_IN_CALL', 'You are already in another call');
      const session = await this.repo.createSession(tx, {
        consultationId: c.id,
        mode,
        channel: newChannel(),
        callerUserId: me.userId,
        callerRole: me.role,
        calleeUserId: peer.userId,
        ringExpiresAt: new Date(now.getTime() + s.rtcRingSeconds * 1000),
      });
      const callerUid = newUid();
      let calleeUid = newUid();
      while (calleeUid === callerUid) calleeUid = newUid();
      const caller = {
        sessionId: session.id,
        userId: me.userId,
        role: me.role,
        uid: callerUid,
        state: 'JOINED' as const,
        joinedAt: now,
      };
      const callee = {
        sessionId: session.id,
        userId: peer.userId,
        role: peer.role,
        uid: calleeUid,
        state: 'RINGING' as const,
      };
      if ((await this.repo.addParticipants(tx, [caller])) !== 1)
        throw conflict('ALREADY_IN_CALL', 'You are already in another call');
      let ringing = (await this.repo.addParticipants(tx, [callee])) === 1;
      if (!ringing && (await this.clearIfStale(tx, peer.userId, now)) === null)
        ringing = (await this.repo.addParticipants(tx, [callee])) === 1;
      if (!ringing) {
        await this.finish(tx, session, 'BUSY', 'PEER_BUSY', now);
        used[mode] += 1;
        return { kind: 'busy' as const, session, attemptsLeft: this.left(used, s.maxCallAttempts) };
      }
      await this.deps.realtimeService.push(tx, [
        {
          room: rooms.user(peer.userId),
          event: 'call.ring',
          data: this.ringView(session, me.role, names),
        },
        this.statusPush(session.consultationId, session, 'RINGING', now),
      ]);
      return { kind: 'ringing' as const, session, uid: callerUid };
    });
    this.deps.realtimeService.wake();
    if (out.kind === 'busy') {
      this.deps.metrics.rtcOutcomes.inc({ status: 'BUSY', mode });
      throw conflict('PEER_BUSY', 'They are on another call; try again soon', {
        sessionId: out.session.id,
        mode,
        attemptsLeft: out.attemptsLeft,
      });
    }
    if (out.kind === 'ringing') {
      await this.deps.rtcTimers.ringTimeout(out.session.id, s.rtcRingSeconds * 1000);
      await this.pushRing(out.session, peer, me.role, names, s.rtcRingSeconds);
    }
    if (out.kind === 'answered') await this.answered(out.session, now);
    this.deps.metrics.rtcJoins.inc({
      role: me.role,
      kind: out.kind === 'answered' ? 'answer' : out.kind === 'ringing' ? 'ring' : 'rejoin',
    });
    return this.joinView(
      rtc,
      out.session,
      out.uid,
      me,
      s.rtcTokenTtlSeconds,
      out.kind === 'answered' ? 'CONNECTED' : out.session.status,
    );
  }

  /** POST …/rtc/join {sessionId}: the callee answers, or a participant comes back (app restart). */
  async join(who: Who, consultationId: string, sessionId: string) {
    const rtc = this.provider();
    const { me, c } = await this.access(who, consultationId);
    const s = await this.deps.settingsService.snapshot();
    const now = new Date();
    this.requireCallable(c, s.rtcJoinEarlyMinutes, now);
    const out = await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockConsult(tx, c.id);
      const { session, mine } = await this.mine(tx, c.id, sessionId, me);
      if (session.status === 'RINGING' && session.calleeUserId === me.userId)
        return {
          answered: true,
          session: await this.answer(tx, session, mine, now),
          uid: mine.uid,
        };
      if (!LIVE_RTC.includes(session.status))
        throw conflict('CALL_ENDED', 'This call has ended', { status: session.status });
      if (mine.state === 'LEFT') await this.rejoin(tx, mine, now);
      return { answered: false, session, uid: mine.uid };
    });
    if (out.answered) await this.answered(out.session, now);
    await this.beat(out.session.id, me.userId);
    this.deps.metrics.rtcJoins.inc({ role: me.role, kind: out.answered ? 'answer' : 'rejoin' });
    return this.joinView(
      rtc,
      out.session,
      out.uid,
      me,
      s.rtcTokenTtlSeconds,
      out.answered ? 'CONNECTED' : out.session.status,
    );
  }

  /** POST …/rtc/renew {sessionId}: a fresh token before the old one ends (live calls only). */
  async renew(who: Who, consultationId: string, sessionId: string) {
    const rtc = this.provider();
    const { me, c } = await this.access(who, consultationId);
    const session = await this.repo.byId(sessionId);
    if (session?.consultationId !== c.id) throw new NotFoundError('Call');
    const mine = (await this.repo.participantsOf(session.id)).find((p) => p.userId === me.userId);
    if (mine === undefined) throw new NotFoundError('Call');
    if (!LIVE_RTC.includes(session.status) || mine.state === 'LEFT')
      throw conflict('CALL_ENDED', 'This call has ended', { status: session.status });
    const s = await this.deps.settingsService.snapshot();
    await this.beat(session.id, me.userId);
    this.deps.metrics.rtcJoins.inc({ role: me.role, kind: 'renew' });
    return this.joinView(rtc, session, mine.uid, me, s.rtcTokenTtlSeconds, session.status);
  }

  /** POST …/rtc/leave {sessionId}: hang up. Before an answer the caller cancels (not an attempt). */
  async leave(who: Who, consultationId: string, sessionId: string) {
    const { me, c } = await this.access(who, consultationId);
    const now = new Date();
    const out = await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockConsult(tx, c.id);
      const { session } = await this.mine(tx, c.id, sessionId, me);
      if (!LIVE_RTC.includes(session.status))
        return { session, status: session.status, moved: false };
      const status: RtcEnd =
        session.status === 'CONNECTED'
          ? 'ENDED'
          : session.callerUserId === me.userId
            ? 'CANCELLED'
            : 'DECLINED';
      const moved = await this.finish(
        tx,
        session,
        status,
        status === 'ENDED' ? 'HUNG_UP' : status,
        now,
      );
      return { session, status, moved };
    });
    await this.after(out.session, out.moved);
    return { sessionId: out.session.id, status: out.status };
  }

  /** POST …/rtc/decline {sessionId}: the callee says no (counts as the caller's attempt). */
  async decline(who: Who, consultationId: string, sessionId: string) {
    const { me, c } = await this.access(who, consultationId);
    const now = new Date();
    const out = await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockConsult(tx, c.id);
      const { session } = await this.mine(tx, c.id, sessionId, me);
      if (session.calleeUserId !== me.userId)
        throw conflict('NOT_THE_CALLEE', 'Only the person being called can decline');
      if (session.status !== 'RINGING') return { session, status: session.status, moved: false };
      const moved = await this.finish(tx, session, 'DECLINED', 'DECLINED', now);
      return { session, status: 'DECLINED' as const, moved };
    });
    await this.after(out.session, out.moved);
    return { sessionId: out.session.id, status: out.status };
  }

  /** POST …/rtc/sessions/{id}/client-report: setup time, failed joins, moved to a phone call. */
  async report(
    userId: string,
    sessionId: string,
    r: { setupMs?: number; joinFailures?: number; pstnFallback?: boolean },
  ) {
    const ok = await this.repo.report(sessionId, userId, {
      ...(r.setupMs === undefined ? {} : { setupMs: r.setupMs }),
      ...(r.joinFailures === undefined ? {} : { joinFailures: r.joinFailures }),
      ...(r.pstnFallback === true ? { pstnFallback: true } : {}),
    });
    if (!ok) throw new NotFoundError('Call');
    if (r.setupMs !== undefined) this.deps.metrics.rtcSetupSeconds.observe(r.setupMs / 1000);
    if (r.joinFailures) this.deps.metrics.rtcJoinFailures.inc(r.joinFailures);
    if (r.pstnFallback === true) this.deps.metrics.rtcPstnFallbacks.inc();
    return { sessionId, saved: true };
  }

  /** Socket `rtc.heartbeat {sessionId}` (every 30 s in a call): the user is still there. */
  async heartbeat(userId: string, sessionId: string) {
    await this.beat(sessionId, userId);
    return { sessionId, expiresInSeconds: HEARTBEAT_TTL_SECONDS };
  }

  /** Rings waiting for this user (socket / HTTP `sync` after a reconnect). */
  async ringsFor(userId: string) {
    const rows = await this.repo.ringingFor(userId);
    const now = Date.now();
    const sessions = (await this.repo.byIds(rows.map((r) => r.sessionId))).filter(
      (s) => s.status === 'RINGING' && s.ringExpiresAt.getTime() > now,
    );
    const out = [];
    for (const s of sessions) {
      const c = await this.deps.consultationsService.pairOf(s.consultationId);
      const names = await this.namesOf(c);
      out.push(this.ringView(s, s.callerRole === 'VET' ? 'VET' : 'FARMER', names));
    }
    return out;
  }

  /** Ended in-app calls of many consults (vet app call log; CANCELLED is dropped by the mapper). */
  async ofConsults(ids: readonly string[]) {
    return await this.repo.forConsults(ids);
  }

  /** Unanswered attempts left per mode for this caller (vet app workspace). */
  async attemptsLeft(consultationId: string, callerUserId: string) {
    const s = await this.deps.settingsService.snapshot();
    return this.left(await this.repo.unanswered(consultationId, callerUserId), s.maxCallAttempts);
  }

  // ── jobs + lifecycle ──

  /** Delayed job `ring-timeout`: still ringing → MISSED (a late or repeated job does nothing). */
  async ringTimeout(sessionId: string) {
    const first = await this.repo.byId(sessionId);
    if (first?.status !== 'RINGING') return { outcome: 'ignored' as const };
    const now = new Date();
    const out = await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockConsult(tx, first.consultationId);
      const session = await this.repo.byId(sessionId, tx);
      if (session?.status !== 'RINGING') return null;
      return (await this.finish(tx, session, 'MISSED', 'NO_ANSWER', now)) ? session : null;
    });
    if (out === null) return { outcome: 'ignored' as const };
    await this.after(out, true, true);
    return { outcome: 'missed' as const };
  }

  /**
   * Safety net every 5 min (rtc-sweep): rings the delayed job missed, and connected calls where
   * nobody has sent a heartbeat for 90 s (the app died and the leave webhook never came).
   */
  async sweep() {
    const now = new Date();
    const rows = await this.repo.sweepCandidates(
      new Date(now.getTime() - 30_000),
      new Date(now.getTime() - 3 * 60_000),
    );
    let missed = 0;
    let ended = 0;
    for (const row of rows) {
      if (row.status === 'RINGING') {
        if ((await this.ringTimeout(row.id)).outcome === 'missed') missed += 1;
        continue;
      }
      const parts = await this.repo.participantsOf(row.id);
      const alive = await this.deps.redis.exists(
        ...parts.map((p) => vetKeys.rtcHeartbeat(row.id, p.userId)),
      );
      if (alive > 0) continue;
      const moved = await this.deps.runInTransaction(async (tx) => {
        await this.repo.lockConsult(tx, row.consultationId);
        const session = await this.repo.byId(row.id, tx);
        return session?.status === 'CONNECTED'
          ? this.finish(tx, session, 'ENDED', 'NO_HEARTBEAT', now)
          : false;
      });
      if (moved) {
        ended += 1;
        this.deps.realtimeService.wake();
      }
    }
    return { checked: rows.length, missed, ended };
  }

  /**
   * Consultations lifecycle hook (same transaction): a consult that leaves ASSIGNED / IN_PROGRESS /
   * BOOKED ends its live call. No advisory lock here (the caller holds the consult row; moves are
   * conditional), so the lock order stays consult row → session row.
   */
  async endForConsult(tx: Tx, consultationId: string, to: string): Promise<void> {
    if (CALLABLE_CONSULT.has(to)) return;
    const live = await this.repo.liveOfConsult(consultationId, tx);
    if (live === null) return;
    await this.finish(
      tx,
      live,
      live.status === 'RINGING' ? 'CANCELLED' : 'ENDED',
      `CONSULT_${to}`.slice(0, 40),
      new Date(),
    );
  }

  // ── Agora webhook ──

  /**
   * POST /vet/webhooks/rtc (public, signed with AGORA_NCS_SECRET over the raw body). Idempotent per
   * noticeId; a leave older than the participant's last join is ignored (events can arrive late).
   */
  async webhook(raw: Buffer, signature: string | undefined) {
    const secret = this.deps.config.AGORA_NCS_SECRET;
    if (secret === undefined) throw new NotFoundError('Route');
    if (!verifyAgoraSignature(secret, raw, signature))
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Invalid webhook signature', 401);
    let notice: AgoraNotice;
    try {
      notice = Joi.attempt(JSON.parse(raw.toString('utf8')), webhookSchema) as AgoraNotice;
    } catch {
      return { outcome: 'ignored' as const };
    }
    const channel = notice.payload.channelName;
    const first = await this.repo.byChannel(channel);
    const at = notice.payload.ts === undefined ? new Date() : new Date(notice.payload.ts * 1000);
    const out = await this.deps.runInTransaction(async (tx) => {
      if (first !== null) await this.repo.lockConsult(tx, first.consultationId);
      const fresh = await this.repo.recordWebhook(tx, {
        noticeId: notice.noticeId,
        eventType: notice.eventType,
        channel,
        payload: notice as unknown as object,
      });
      if (!fresh) return { outcome: 'duplicate' as const, session: null, moved: false };
      if (first === null) return { outcome: 'ignored' as const, session: null, moved: false };
      const session = await this.repo.byId(first.id, tx);
      if (session === null || !LIVE_RTC.includes(session.status))
        return { outcome: 'ignored' as const, session: null, moved: false };
      const parts = await this.repo.participantsOf(session.id, tx);
      const who = parts.find((p) => p.uid === notice.payload.uid);
      if (AGORA_JOIN.has(notice.eventType) && who?.joinedAt === null) {
        await this.repo.updateParticipant(tx, who.id, { joinedAt: at });
        return { outcome: 'applied' as const, session, moved: false };
      }
      let end: RtcEnd | null = null;
      if (notice.eventType === AGORA_CHANNEL_DESTROY)
        end = session.status === 'RINGING' ? 'CANCELLED' : 'ENDED';
      else if (
        AGORA_LEAVE.has(notice.eventType) &&
        who !== undefined &&
        who.state !== 'LEFT' &&
        (who.joinedAt === null || at >= who.joinedAt)
      )
        end =
          session.status === 'CONNECTED'
            ? 'ENDED'
            : who.userId === session.callerUserId
              ? 'CANCELLED'
              : null;
      if (end === null) return { outcome: 'ignored' as const, session: null, moved: false };
      const moved = await this.finish(tx, session, end, 'LEFT_CHANNEL', at);
      return { outcome: moved ? ('applied' as const) : ('ignored' as const), session, moved };
    });
    if (out.session !== null) await this.after(out.session, out.moved);
    return { outcome: out.outcome };
  }

  // ── admin ──

  async adminList(q: { live: boolean; cursor?: string; limit: number }) {
    const rows = await this.repo.adminList({ live: q.live, cursor: q.cursor, take: q.limit });
    const page = rows.slice(0, q.limit);
    const parts = await this.repo.participantsOfSessions(page.map((r) => r.id));
    const now = Date.now();
    return {
      items: page.map((r) => {
        const mine = parts.filter((p) => p.sessionId === r.id);
        return {
          sessionId: r.id,
          consultationId: r.consultationId,
          mode: r.mode,
          status: r.status,
          callerRole: r.callerRole,
          createdAt: r.createdAt.toISOString(),
          answeredAt: r.answeredAt?.toISOString() ?? null,
          endedAt: r.endedAt?.toISOString() ?? null,
          endReason: r.endReason,
          seconds:
            r.status === 'CONNECTED' && r.answeredAt !== null
              ? Math.round((now - r.answeredAt.getTime()) / 1000)
              : r.connectedSec,
          joinFailures: mine.reduce((n, p) => n + p.joinFailures, 0),
          pstnFallback: mine.some((p) => p.pstnFallback),
          setupMs: mine.find((p) => p.setupMs !== null)?.setupMs ?? null,
        };
      }),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async adminStats(from: Date, to: Date) {
    const { byStatus, connected, report } = await this.repo.adminStats(from, to);
    const count = (status?: string, mode?: string) =>
      byStatus
        .filter(
          (r) =>
            (status === undefined || r.status === status) &&
            (mode === undefined || r.mode === mode),
        )
        .reduce((n, r) => n + r._count._all, 0);
    const total = count();
    const answered = count('ENDED');
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      calls: total,
      byMode: { VOICE: count(undefined, 'VOICE'), VIDEO: count(undefined, 'VIDEO') },
      byStatus: Object.fromEntries(
        ['CONNECTED', 'RINGING', 'ENDED', 'MISSED', 'DECLINED', 'BUSY', 'CANCELLED', 'FAILED'].map(
          (st) => [st, count(st)],
        ),
      ),
      answerRatePct: total === 0 ? null : Math.round((answered / total) * 1000) / 10,
      avgConnectedSec:
        connected._avg.connectedSec === null ? null : Math.round(connected._avg.connectedSec),
      totalConnectedSec: connected._sum.connectedSec ?? 0,
      joinFailures: Number(report?.failures ?? 0),
      pstnFallbacks: Number(report?.fallbacks ?? 0),
      avgSetupMs: report?.setupMs == null ? null : Math.round(report.setupMs),
    };
  }

  // ── steps ──

  private provider(): RtcProvider {
    const rtc = this.deps.rtc;
    if (rtc === null)
      throw new ServiceUnavailableError('In-app calls are not available; use the phone call');
    return rtc;
  }

  private async access(who: Who, consultationId: string) {
    const svc = this.deps.consultationsService;
    if (who.kind === 'vet') {
      const c: CallableConsult = await svc.callableByVet(who.staff, consultationId);
      return { me: { userId: who.staff.userId, role: 'VET' } as RtcViewer, c };
    }
    const c: CallableConsult = await svc.callableByFarmer(who.farmer, consultationId);
    return { me: { userId: who.farmer.userId, role: 'FARMER' } as RtcViewer, c };
  }

  private requireCallable(c: CallableConsult, earlyMinutes: number, now: Date): void {
    const ok =
      c.status === 'ASSIGNED' ||
      c.status === 'IN_PROGRESS' ||
      (c.status === 'BOOKED' &&
        c.slotStart !== null &&
        c.slotStart.getTime() - earlyMinutes * 60_000 <= now.getTime());
    if (!ok)
      throw conflict('CONSULT_NOT_LIVE', 'Calls work only while the consultation is live', {
        status: c.status,
      });
  }

  /** The other side: the farmer, or the consult's vet (who must have a login). */
  private async peerOf(c: CallableConsult, me: RtcViewer): Promise<Peer> {
    if (me.role === 'VET') return { userId: c.farmerUserId, role: 'FARMER', app: 'CUSTOMER' };
    const vet =
      c.vetId === null ? undefined : (await this.deps.vetsService.briefs([c.vetId])).get(c.vetId);
    if (vet?.userId == null) throw conflict('PEER_UNREACHABLE', 'The vet cannot take calls yet');
    return {
      userId: vet.userId,
      role: 'VET',
      app: vet.linkedUserType === 'VET' ? 'VET' : 'INTERNAL',
    };
  }

  /** Names for the ring screen. A lookup failure never blocks a call (blank names). */
  private async namesOf(c: Pick<CallableConsult, 'farmId' | 'vetId'>): Promise<Names> {
    const [farm, vet] = await Promise.all([
      this.deps.farmClient
        .batch([c.farmId])
        .then((m) => m.get(c.farmId))
        .catch((err: unknown) => {
          this.deps.logger.warn({ err }, 'rtc: farm name lookup failed');
          return undefined;
        }),
      c.vetId === null
        ? undefined
        : this.deps.vetsService.briefs([c.vetId]).then((m) => m.get(c.vetId ?? '')),
    ]);
    return {
      vetName: vet?.name ?? '',
      farmerName: farm?.owner.fullName ?? '',
      farmName: farm?.name ?? '',
    };
  }

  private async mine(tx: Tx, consultationId: string, sessionId: string, me: RtcViewer) {
    const session = await this.repo.byId(sessionId, tx);
    if (session?.consultationId !== consultationId) throw new NotFoundError('Call');
    const mine = (await this.repo.participantsOf(session.id, tx)).find(
      (p) => p.userId === me.userId,
    );
    if (mine === undefined) throw new NotFoundError('Call');
    return { session, mine };
  }

  /** RINGING → CONNECTED by the callee. touchVetActivity first: lock order consult → session. */
  private async answer(tx: Tx, session: RtcSessionRow, mine: RtcParticipantRow, now: Date) {
    await this.deps.consultationsService.touchVetActivity(tx, session.consultationId);
    if (
      !(await this.repo.advance(tx, session.id, 'RINGING', {
        status: 'CONNECTED',
        answeredAt: now,
      }))
    )
      throw conflict('CALL_ENDED', 'This call has ended');
    await this.repo.updateParticipant(tx, mine.id, { state: 'JOINED', joinedAt: now });
    const next = { ...session, status: 'CONNECTED' as const, answeredAt: now };
    await this.deps.realtimeService.push(tx, [
      this.statusPush(session.consultationId, next, 'CONNECTED', now, session.callerUserId),
      this.statusPush(session.consultationId, next, 'CONNECTED', now, session.calleeUserId),
      this.statusPush(session.consultationId, next, 'CONNECTED', now),
      {
        room: rooms.user(session.calleeUserId),
        event: 'call.answered_elsewhere',
        data: {
          sessionId: session.id,
          consultationId: session.consultationId,
          at: now.toISOString(),
        },
      },
    ]);
    return next;
  }

  private async rejoin(tx: Tx, mine: RtcParticipantRow, now: Date) {
    await this.repo.updateParticipant(tx, mine.id, {
      state: 'JOINED',
      joinedAt: now,
      leftAt: null,
    });
  }

  /** After an answer: the ring timer goes, the ring push is replaced, metrics. */
  private async answered(session: RtcSessionRow, now: Date) {
    this.deps.realtimeService.wake();
    await this.deps.rtcTimers.cancel(session.id);
    await this.pushCancel(session, 'CONNECTED');
    this.deps.metrics.rtcAnswerSeconds.observe(
      (now.getTime() - session.createdAt.getTime()) / 1000,
    );
  }

  /**
   * After a call ended (`session` = the row before it ended): relay wake; a ring also loses its
   * timer (not from inside the timer job itself) and its push on the callee's devices.
   */
  private async after(session: RtcSessionRow, moved: boolean, fromTimer = false) {
    if (!moved) return;
    this.deps.realtimeService.wake();
    if (session.status === 'RINGING') {
      if (!fromTimer) await this.deps.rtcTimers.cancel(session.id);
      await this.pushCancel(session, 'ENDED');
    }
  }

  /**
   * The user's live call row elsewhere, unless it is stale: the ring ran out, or a joined
   * participant of a connected call sent no heartbeat for 90 s. A stale call is ended (forward
   * only, no lock needed). Returns the blocking row, or null when the user is free.
   */
  private async clearIfStale(tx: Tx, userId: string, now: Date): Promise<RtcParticipantRow | null> {
    const p = await this.repo.liveParticipantOf(userId, tx);
    if (p === null) return null;
    const s = await this.repo.byId(p.sessionId, tx);
    const ringOver = s?.status === 'RINGING' && s.ringExpiresAt < now;
    const silent =
      s?.status === 'CONNECTED' &&
      p.state === 'JOINED' &&
      (p.joinedAt ?? p.createdAt).getTime() < now.getTime() - STALE_MS &&
      (await this.deps.redis.exists(vetKeys.rtcHeartbeat(s.id, userId))) === 0;
    if (s !== null && LIVE_RTC.includes(s.status) && !ringOver && !silent) return p;
    if (s !== null && LIVE_RTC.includes(s.status))
      await this.finish(tx, s, s.status === 'RINGING' ? 'MISSED' : 'ENDED', 'STALE', now);
    else await this.repo.updateParticipant(tx, p.id, { state: 'LEFT', leftAt: now });
    return null;
  }

  /**
   * A live session → its end status (conditional; false if it moved meanwhile): everyone LEFT,
   * `call.ended` to both people + the consult room, the chat card, the event for the bell.
   */
  private async finish(tx: Tx, session: RtcSessionRow, status: RtcEnd, reason: string, at: Date) {
    const connectedSec =
      status === 'ENDED' && session.answeredAt !== null
        ? Math.max(0, Math.round((at.getTime() - session.answeredAt.getTime()) / 1000))
        : 0;
    if (connectedSec > 0)
      await this.deps.consultationsService.touchVetActivity(tx, session.consultationId);
    const moved = await this.repo.advance(tx, session.id, session.status, {
      status,
      endedAt: at,
      endReason: reason.slice(0, 40),
      connectedSec,
    });
    if (!moved) return false;
    await this.repo.leaveAll(tx, session.id, at);
    const pair = await this.deps.consultationsService.pairOf(session.consultationId);
    const data = {
      sessionId: session.id,
      consultationId: session.consultationId,
      mode: session.mode,
      status,
      reason: reason.slice(0, 40),
      connectedSec,
      at: at.toISOString(),
    };
    await this.deps.realtimeService.push(tx, [
      { room: rooms.user(session.callerUserId), event: 'call.ended', data },
      { room: rooms.user(session.calleeUserId), event: 'call.ended', data },
      { room: rooms.consultation(session.consultationId), event: 'call.ended', data },
    ]);
    if (pair.vetId !== null && (connectedSec > 0 || UNANSWERED.includes(status)))
      await this.deps.chatService.postCard(
        tx,
        { farmId: pair.farmId, vetId: pair.vetId, farmerUserId: pair.farmerUserId },
        connectedSec > 0
          ? {
              type: 'CALL_ENDED',
              data: { consultationId: session.consultationId, connectedSec, mode: session.mode },
            }
          : {
              type: 'CALL_MISSED',
              data: {
                consultationId: session.consultationId,
                mode: session.mode,
                outcome: status,
                by: session.callerRole,
              },
            },
        session.consultationId,
      );
    const vet =
      pair.vetId === null
        ? undefined
        : (await this.deps.vetsService.briefs([pair.vetId])).get(pair.vetId);
    await emitVetEvent(
      tx,
      VET_EVENTS.rtcSessionChanged,
      {
        sessionId: session.id,
        consultationId: session.consultationId,
        farmId: pair.farmId,
        vetId: pair.vetId,
        mode: session.mode,
        status,
        callerUserId: session.callerUserId,
        callerRole: session.callerRole === 'VET' ? 'VET' : 'FARMER',
        calleeUserId: session.calleeUserId,
        calleeApp:
          session.callerRole === 'VET'
            ? 'CUSTOMER'
            : vet?.linkedUserType === 'VET'
              ? 'VET'
              : 'INTERNAL',
        connectedSec,
        endedAt: at.toISOString(),
      },
      `consult:${session.consultationId}`,
    );
    this.deps.metrics.rtcOutcomes.inc({ status, mode: session.mode });
    return true;
  }

  private left(used: Record<RtcMode, number>, max: number) {
    return { VOICE: Math.max(0, max - used.VOICE), VIDEO: Math.max(0, max - used.VIDEO) };
  }

  private async beat(sessionId: string, userId: string) {
    await this.deps.redis.set(
      vetKeys.rtcHeartbeat(sessionId, userId),
      '1',
      'EX',
      HEARTBEAT_TTL_SECONDS,
    );
  }

  private statusPush(
    consultationId: string,
    session: Pick<RtcSessionRow, 'id' | 'mode'>,
    status: string,
    at: Date,
    userId?: string,
  ): Push {
    return {
      room: userId === undefined ? rooms.consultation(consultationId) : rooms.user(userId),
      event: 'call.status',
      data: {
        sessionId: session.id,
        consultationId,
        mode: session.mode,
        status,
        at: at.toISOString(),
      },
    };
  }

  /** `call.ring` (socket + push): who is calling, for which consult, until when. */
  private ringView(session: RtcSessionRow, from: 'FARMER' | 'VET', names: Names) {
    return {
      sessionId: session.id,
      consultationId: session.consultationId,
      mode: session.mode,
      from: {
        role: from,
        name: from === 'VET' ? names.vetName : names.farmerName,
        farm: names.farmName,
      },
      expiresAt: session.ringExpiresAt.toISOString(),
      at: session.createdAt.toISOString(),
    };
  }

  private joinView(
    rtc: RtcProvider,
    session: RtcSessionRow,
    uid: number,
    me: RtcViewer,
    ttlSeconds: number,
    status: string,
  ) {
    return {
      sessionId: session.id,
      consultationId: session.consultationId,
      mode: session.mode,
      status,
      role: me.role,
      appId: rtc.appId,
      channel: session.channel,
      uid,
      token: rtc.token(session.channel, uid, ttlSeconds),
      expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
      ringExpiresAt: session.ringExpiresAt.toISOString(),
      encryption: mediaKeys(this.deps.config.RTC_MEDIA_SECRET, session.id),
    };
  }

  private async pushRing(
    session: RtcSessionRow,
    peer: Peer,
    from: 'FARMER' | 'VET',
    names: Names,
    ttl: number,
  ) {
    if (peer.app === 'INTERNAL') return;
    const view = this.ringView(session, from, names);
    await this.deps.notificationClient.urgent({
      userIds: [peer.userId],
      app: peer.app,
      type: 'vet.call.ring',
      data: {
        sessionId: view.sessionId,
        consultationId: view.consultationId,
        mode: view.mode,
        fromRole: view.from.role,
        fromName: view.from.name.slice(0, 120),
        farmName: view.from.farm.slice(0, 120),
        expiresAt: view.expiresAt,
      },
      ttlSeconds: ttl,
      collapseKey: `call-${session.id}`,
      idempotencyKey: `rtc-ring-${session.id}`,
    });
  }

  /** Stop the ring on the callee's devices (same collapse key replaces an unsent ring). */
  private async pushCancel(session: RtcSessionRow, why: 'CONNECTED' | 'ENDED') {
    let app: 'VET' | 'CUSTOMER' = 'CUSTOMER';
    if (session.callerRole !== 'VET') {
      const pair = await this.deps.consultationsService.pairOf(session.consultationId);
      const vet =
        pair.vetId === null
          ? undefined
          : (await this.deps.vetsService.briefs([pair.vetId])).get(pair.vetId);
      if (vet?.linkedUserType !== 'VET') return;
      app = 'VET';
    }
    await this.deps.notificationClient.urgent({
      userIds: [session.calleeUserId],
      app,
      type: 'vet.call.cancel',
      data: { sessionId: session.id, consultationId: session.consultationId, why },
      ttlSeconds: 60,
      collapseKey: `call-${session.id}`,
      idempotencyKey: `rtc-cancel-${session.id}`,
    });
  }
}
