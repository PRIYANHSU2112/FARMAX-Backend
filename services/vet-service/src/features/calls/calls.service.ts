import { AppError, ErrorCode, NotFoundError, ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { type RunInTransaction, isUniqueViolation } from '@farmx/database';

import type { AuthClient } from '../../adapters/auth-client.js';
import { requireBookableMode } from '../../adapters/modes.js';
import type { TelephonyEvent, TelephonyProvider } from '../../adapters/telephony.js';
import type { VetConfig } from '../../config/index.js';
import type { Farmer, Staff } from '../../middleware/guards.js';
import { conflict } from '../../middleware/http.js';
import type { ChatService } from '../chat/index.js';
import type { ConsultationsService } from '../consultations/index.js';
import { type RealtimeService, rooms } from '../realtime/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetsService } from '../vets/index.js';
import type { CallSessionRow, CallsRepository } from './calls.repository.js';
import { CALL_RANK, type CallStatus, LIVE_CALL, STATUS_OF_EVENT } from './calls.types.js';

interface CallableConsult {
  id: string;
  status: string;
  mode: string;
  vetId: string | null;
  farmerUserId: string;
}

const callView = (s: CallSessionRow) => ({
  callSessionId: s.id,
  status: s.status,
  attempt: s.attempt,
  connectedSec: s.connectedSec,
  answeredAt: s.answeredAt?.toISOString() ?? null,
  endedAt: s.endedAt?.toISOString() ?? null,
});

/**
 * Masked voice calls (D-63 phase 3). "Call me" (farmer) / "Call" (vet) during an IN_PROGRESS
 * VOICE consult → the vendor bridges both phones through a virtual number (neither side sees the
 * other's number; recording off). The vendor is called OUTSIDE the transaction: INSERT INITIATING
 * → bridge → store providerCallId. Webhooks are signed (HMAC over canonical JSON), idempotent per
 * (callId, event) and only move a session forward. A connected call counts as vet activity.
 */
export class CallsService {
  constructor(
    private readonly deps: {
      callsRepository: CallsRepository;
      runInTransaction: RunInTransaction;
      consultationsService: ConsultationsService;
      settingsService: SettingsService;
      vetsService: VetsService;
      authClient: AuthClient;
      telephony: TelephonyProvider | null;
      realtimeService: RealtimeService;
      chatService: ChatService;
      config: Readonly<VetConfig>;
      logger: Logger;
    },
  ) {}

  private get repo() {
    return this.deps.callsRepository;
  }

  /** POST /vet/consultations/{id}/call-me (farmer). */
  async callMe(farmer: Farmer, consultationId: string) {
    const c = await this.deps.consultationsService.callableByFarmer(farmer, consultationId);
    return this.start(c, 'FARMER', farmer.userId);
  }

  /** POST /vet/doctor/consultations/{id}/call (vet). */
  async vetCall(staff: Staff, consultationId: string) {
    const c = await this.deps.consultationsService.callableByVet(staff, consultationId);
    return this.start(c, 'VET', staff.userId);
  }

  /** D-81 vet app: call sessions of many consults. */
  async ofConsults(ids: readonly string[]) {
    return ids.length === 0 ? [] : await this.repo.forConsults(ids);
  }

  /** The latest call of a consultation (consultation views), or null. */
  async latestFor(consultationId: string) {
    const s = await this.repo.latestFor(consultationId);
    return s === null ? null : callView(s);
  }

  private async start(c: CallableConsult, by: 'FARMER' | 'VET', userId: string) {
    requireBookableMode(this.deps.config, 'VOICE');
    const tel = this.deps.telephony;
    if (tel === null) throw new ServiceUnavailableError('Voice calls are not available');
    if (c.mode !== 'VOICE')
      throw conflict('NOT_A_VOICE_CONSULT', 'Switch the consultation to VOICE first');
    if (c.status !== 'IN_PROGRESS' || c.vetId === null)
      throw conflict('CONSULT_NOT_LIVE', 'Calls work only while the consultation is in progress');
    const s = await this.deps.settingsService.snapshot();
    const vet = (await this.deps.vetsService.briefs([c.vetId])).get(c.vetId);
    const [vetContact, farmerContact] = await Promise.all([
      vet?.userId == null ? null : this.deps.authClient.contact(vet.userId),
      this.deps.authClient.contact(c.farmerUserId),
    ]);
    if (vetContact?.phone == null || farmerContact?.phone == null)
      throw conflict('PHONE_MISSING', 'A phone number is missing for this call');
    let session: CallSessionRow;
    try {
      session = await this.deps.runInTransaction(async (tx) => {
        await this.repo.lockConsultCalls(tx, c.id);
        const prior = await this.repo.forConsult(c.id, tx);
        if (prior.some((p) => LIVE_CALL.includes(p.status)))
          throw conflict('CALL_IN_PROGRESS', 'A call is already ringing or connected');
        if (prior.length >= s.maxCallAttempts)
          throw conflict(
            'CALL_ATTEMPTS_USED',
            `All ${String(s.maxCallAttempts)} call attempts were used; continue in chat`,
          );
        return this.repo.create(tx, {
          consultationId: c.id,
          provider: tel.name,
          attempt: prior.length + 1,
          requestedBy: by,
          requestedById: userId,
        });
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('CALL_IN_PROGRESS', 'A call is already ringing or connected');
      throw err;
    }
    try {
      const { providerCallId } = await tel.bridge({
        callSessionId: session.id,
        vetPhone: vetContact.phone,
        farmerPhone: farmerContact.phone,
        virtualNumber: this.deps.config.TELEPHONY_VIRTUAL_NUMBER,
        maxSec: s.maxCallSeconds,
      });
      session = await this.repo.update(session.id, { providerCallId });
    } catch (err) {
      this.deps.logger.warn({ err, callSessionId: session.id }, 'telephony bridge failed');
      await this.repo.update(session.id, {
        status: 'FAILED',
        endedAt: new Date(),
        failureReason: 'The call could not be placed',
      });
      throw new ServiceUnavailableError('The call could not be placed; try again', { cause: err });
    }
    return { ...callView(session), virtualNumber: this.deps.config.TELEPHONY_VIRTUAL_NUMBER };
  }

  /**
   * POST /vet/webhooks/telephony (public, signed). Duplicate (callId, event) → `duplicate`; an
   * event that would move the session backwards (late RINGING after COMPLETED) → `ignored`.
   */
  async webhook(event: TelephonyEvent, signature: string | undefined) {
    const tel = this.deps.telephony;
    if (tel === null) throw new NotFoundError('Route');
    if (!tel.verify(event, signature))
      throw new AppError(ErrorCode.UNAUTHORIZED, 'Invalid webhook signature', 401);
    const out = await this.deps.runInTransaction(async (tx) => {
      const fresh = await this.repo.recordEvent(tx, {
        providerCallId: event.callId,
        event: event.event,
        occurredAt: new Date(event.occurredAt),
        payload: event as unknown as object,
      });
      if (!fresh) return { outcome: 'duplicate' as const };
      const session = await this.repo.byProviderCallIdForUpdate(tx, event.callId);
      if (session === null) {
        this.deps.logger.warn({ callId: event.callId }, 'telephony event for an unknown call');
        return { outcome: 'ignored' as const };
      }
      const next: CallStatus = STATUS_OF_EVENT[event.event];
      if (CALL_RANK[next] <= CALL_RANK[session.status]) return { outcome: 'ignored' as const };
      const at = new Date(event.occurredAt);
      const connectedSec =
        next === 'COMPLETED'
          ? (event.durationSec ??
            (session.answeredAt === null
              ? 0
              : Math.max(0, Math.round((at.getTime() - session.answeredAt.getTime()) / 1000))))
          : session.connectedSec;
      const moved = await this.repo.advance(tx, session.id, session.status, {
        status: next,
        ...(next === 'IN_PROGRESS' ? { answeredAt: at } : {}),
        ...(CALL_RANK[next] === 3 ? { endedAt: at, connectedSec } : {}),
        ...(next === 'FAILED' ? { failureReason: event.reason?.slice(0, 300) ?? 'Failed' } : {}),
      });
      if (!moved) return { outcome: 'ignored' as const };
      if (next === 'IN_PROGRESS' || (next === 'COMPLETED' && connectedSec > 0))
        await this.deps.consultationsService.touchVetActivity(tx, session.consultationId);
      await this.deps.realtimeService.push(tx, [
        {
          room: rooms.consultation(session.consultationId),
          event: 'call.status',
          data: {
            consultationId: session.consultationId,
            callSessionId: session.id,
            status: next,
            attempt: session.attempt,
            connectedSec,
          },
        },
      ]);
      if (next === 'COMPLETED') {
        const pair = await this.deps.consultationsService.pairOf(session.consultationId);
        if (pair.vetId !== null)
          await this.deps.chatService.postCard(
            tx,
            { farmId: pair.farmId, vetId: pair.vetId, farmerUserId: pair.farmerUserId },
            {
              type: 'CALL_ENDED',
              data: {
                consultationId: session.consultationId,
                connectedSec,
                attempt: session.attempt,
              },
            },
            session.consultationId,
          );
      }
      return { outcome: 'applied' as const, status: next };
    });
    if (out.outcome === 'applied') this.deps.realtimeService.wake();
    return out;
  }
}
