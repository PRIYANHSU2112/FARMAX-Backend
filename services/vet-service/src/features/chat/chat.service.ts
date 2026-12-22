import { NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import type { FarmFactsV1 } from '@farmx/infra/events';
import type { RealtimeHub } from '@farmx/infra/realtime';
import { VET_EVENTS } from '@farmx/infra/events';

import { emitVetEvent } from '../../adapters/events.js';
import type { FarmAccess } from '../../adapters/farm-access.js';
import type { MediaClient } from '../../adapters/media-client.js';
import { modeViews } from '../../adapters/modes.js';
import type { VetConfig } from '../../config/index.js';
import { conflict, invalid } from '../../middleware/http.js';
import type { ConsultationsService } from '../consultations/index.js';
import type { RtcService } from '../rtc/index.js';
import { type Push, type RealtimeService, rooms } from '../realtime/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetBrief, VetsService } from '../vets/index.js';
import type { ChatRepository, ConversationRow, MessageRow } from './chat.repository.js';
import {
  type ChatPair,
  type ChatViewer,
  type HistoryQuery,
  type SendInput,
  type SystemCard,
  MESSAGES_PAGE,
} from './chat.types.js';

const KIND_OF = { image: 'IMAGE', video: 'VIDEO', document: 'PDF' } as const;

const preview = (m: MessageRow | undefined) =>
  m === undefined
    ? null
    : {
        seq: m.seq,
        kind: m.kind,
        text:
          m.kind === 'SYSTEM_CARD'
            ? (m.cardType ?? '')
            : (m.body ?? '').slice(0, 120) || (m.kind === 'MEDIA' ? '📎' : ''),
        senderRole: m.senderRole,
        at: m.createdAt.toISOString(),
      };

const vetView = (v: VetBrief | undefined, vetId: string) => ({
  vetId,
  name: v?.name ?? null,
  photoUrl: v?.photoUrl ?? null,
  degrees: v?.degrees ?? [],
  title: v?.title ?? null,
});

/** D-81 sync overlap: app clocks differ a little between replicas; a repeat is harmless (versions). */
const SYNC_OVERLAP_MS = 5_000;
const FIRST_ID = '00000000-0000-0000-0000-000000000000';

/** Opaque keyset of GET /me/chat/sync: base64url([updatedAt ISO, conversationId]). */
const encodeCursor = (at: Date, id: string) =>
  Buffer.from(JSON.stringify([at.toISOString(), id])).toString('base64url');
const decodeCursor = (cursor: string): { at: Date; id: string } | null => {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(v) || typeof v[0] !== 'string' || typeof v[1] !== 'string') return null;
    const at = new Date(v[0]);
    return Number.isNaN(at.getTime()) ? null : { at, id: v[1] };
  } catch {
    return null;
  }
};

/**
 * Farmer ⇄ vet chat (D-63 phase 4; WhatsApp-like). PostgreSQL is the permanent store: every
 * message gets a gap-free per-conversation seq under the conversation row lock and is replayed
 * (never duplicated) for a repeated clientMessageId. Pushes and offline pushes go through the
 * transactional realtime outbox (sent after commit). Access is re-checked on every call and
 * frame: farmers through FarmAccess on the conversation's farm, vets on their own conversations;
 * a revoked participant sees nothing. People may message within `dmWindowDays` of their last
 * consult; history stays readable.
 */
export class ChatService {
  constructor(
    private readonly deps: {
      chatRepository: ChatRepository;
      runInTransaction: RunInTransaction;
      realtimeService: RealtimeService;
      farmAccess: FarmAccess;
      realtimeHub: RealtimeHub;
      vetsService: VetsService;
      consultationsService: ConsultationsService;
      settingsService: SettingsService;
      mediaClient: MediaClient;
      config: Readonly<VetConfig>;
      /** D-81 P4: rings waiting for the user, in `sync` (optional in unit tests). */
      rtcService?: Pick<RtcService, 'ringsFor'>;
      logger: Logger;
    },
  ) {}

  private get repo() {
    return this.deps.chatRepository;
  }

  // ── farm changes (inside the inbox transaction; Redis + socket side effects only) ──

  /**
   * farm.facts_changed.v1 (owner, status …): forget the cached access decision of the owner and of
   * every farmer in this farm's chats, and kick everyone who may have lost access (not the owner, or
   * the farm is not ACTIVE). Access is then re-decided live on the next frame, push or request, so
   * an out-of-order event can never lock the true owner out (#11 / #45).
   */
  async onFarmChanged(d: Pick<FarmFactsV1, 'farmId' | 'ownerUserId' | 'status'>): Promise<void> {
    const users = new Set([d.ownerUserId, ...(await this.repo.farmerUsersOfFarm(d.farmId))]);
    for (const userId of users) {
      await this.deps.farmAccess.forget(userId, d.farmId);
      if (userId !== d.ownerUserId || d.status !== 'ACTIVE')
        this.deps.realtimeHub.kickUser(userId, 'farm access changed');
    }
  }

  // ── lists ──

  /** "My doctors" (farmer) / my patients' chats (vet): last message, unread, last consult. */
  async conversations(viewer: ChatViewer) {
    const parts = await this.repo.participationsOf(viewer.userId, viewer.role);
    const convs = await this.repo.conversationsByIds(parts.map((p) => p.conversationId));
    const allowed = await this.allowedFarms(viewer, convs);
    const visible = convs
      .filter((c) => allowed.has(c.farmId))
      .sort((a, b) => (b.lastMessageAt?.getTime() ?? 0) - (a.lastMessageAt?.getTime() ?? 0));
    const [vets, last, consults] = await Promise.all([
      this.deps.vetsService.briefs(visible.map((c) => c.vetId)),
      this.repo.lastMessages(visible),
      this.deps.consultationsService.latestConsultedForPairs(visible),
    ]);
    const lastOf = new Map(last.map((m) => [m.conversationId, m]));
    const readOf = new Map(parts.map((p) => [p.conversationId, p.lastReadSeq]));
    return visible.map((c) => {
      const consult = consults.find((x) => x.farmId === c.farmId && x.vetId === c.vetId);
      return {
        conversationId: c.id,
        farmId: c.farmId,
        vet: vetView(vets.get(c.vetId), c.vetId),
        lastMessage: preview(lastOf.get(c.id)),
        unread: Math.max(0, c.lastSeq - (readOf.get(c.id) ?? 0)),
        lastConsult:
          consult === undefined
            ? null
            : {
                consultationId: consult.id,
                consultNo: consult.consultNo,
                status: consult.status,
                at: (consult.slotStart ?? consult.createdAt).toISOString(),
              },
        updatedAt: c.updatedAt.toISOString(),
      };
    });
  }

  /** POST /conversations (farmer DM): only with a vet this farm has consulted. */
  async start(viewer: ChatViewer, farmId: string, vetId: string) {
    await this.deps.farmAccess.require(viewer.userId, farmId, 'write');
    if ((await this.deps.consultationsService.latestConsulted(farmId, vetId)) === null)
      throw conflict('NOT_CONSULTED', 'You can message a vet after a consultation with them');
    const id = await this.deps.runInTransaction(async (tx) => {
      const conv = await this.ensure(tx, { farmId, vetId, farmerUserId: viewer.userId });
      await this.repo.ensureParticipant(tx, conv.id, viewer.userId, 'FARMER');
      return conv.id;
    });
    return this.header(viewer, id);
  }

  /** Conversation header: vet / farm, receipts of both sides, live consult (call button). */
  async header(viewer: ChatViewer, conversationId: string) {
    const { conv, me } = await this.open(viewer, conversationId, 'read');
    const [parts, vets, live, window] = await Promise.all([
      this.repo.participantsOf(conv.id),
      this.deps.vetsService.briefs([conv.vetId]),
      this.deps.consultationsService.liveBetween(conv.farmId, conv.vetId),
      this.dmWindow(conv),
    ]);
    const other = parts.find((p) => p.userId !== viewer.userId && p.revokedAt === null);
    const voice = modeViews(this.deps.config).find((m) => m.mode === 'VOICE')?.available === true;
    return {
      conversationId: conv.id,
      farmId: conv.farmId,
      vet: { ...vetView(vets.get(conv.vetId), conv.vetId), replyTimeMinutes: null },
      lastSeq: conv.lastSeq,
      unread: Math.max(0, conv.lastSeq - me.lastReadSeq),
      me: { lastDeliveredSeq: me.lastDeliveredSeq, lastReadSeq: me.lastReadSeq },
      other:
        other === undefined
          ? null
          : {
              role: other.role,
              lastDeliveredSeq: other.lastDeliveredSeq,
              lastReadSeq: other.lastReadSeq,
            },
      liveConsult:
        live === null ? null : { consultationId: live.id, status: live.status, mode: live.mode },
      canCall: voice && live?.status === 'IN_PROGRESS' && live.mode === 'VOICE',
      canMessage: window.open,
      messagingOpenUntil: window.until?.toISOString() ?? null,
    };
  }

  /** History: afterSeq (catch-up, ascending), beforeSeq (scroll back) or the latest page. */
  async history(viewer: ChatViewer, conversationId: string, q: HistoryQuery) {
    const { conv } = await this.open(viewer, conversationId, 'read');
    if (q.afterSeq !== undefined && q.beforeSeq !== undefined)
      throw invalid('query.beforeSeq', 'use afterSeq or beforeSeq, not both');
    const rows = await this.repo.messages(conv.id, {
      ...(q.afterSeq === undefined ? {} : { afterSeq: q.afterSeq }),
      ...(q.beforeSeq === undefined ? {} : { beforeSeq: q.beforeSeq }),
      take: q.limit + 1,
    });
    const hasMore = rows.length > q.limit;
    const page =
      q.afterSeq !== undefined ? rows.slice(0, q.limit) : rows.slice(rows.length - q.limit);
    return {
      conversationId: conv.id,
      lastSeq: conv.lastSeq,
      hasMore,
      messages: await this.views(page, viewer),
    };
  }

  /** GET /me/chat/sync: conversations changed after the cursor (offline catch-up). */
  async sync(viewer: ChatViewer, cursor: string | undefined, limit: number) {
    const after = cursor === undefined ? null : decodeCursor(cursor);
    if (cursor !== undefined && after === null) throw invalid('query.cursor', 'is not valid');
    const parts = await this.repo.participationsOf(viewer.userId, viewer.role);
    const rows = await this.repo.changedSince(
      parts.map((p) => p.conversationId),
      after,
      limit + 1,
    );
    const allowed = await this.allowedFarms(viewer, rows);
    const page = rows.slice(0, limit);
    const last = await this.repo.lastMessages(page);
    const lastOf = new Map(last.map((m) => [m.conversationId, m]));
    const mine = new Map(parts.map((p) => [p.conversationId, p]));
    const tail = page.at(-1);
    return {
      items: page
        .filter((c) => allowed.has(c.farmId))
        .map((c) => {
          const me = mine.get(c.id);
          return {
            conversationId: c.id,
            lastSeq: c.lastSeq,
            unread: Math.max(0, c.lastSeq - (me?.lastReadSeq ?? 0)),
            lastReadSeq: me?.lastReadSeq ?? 0,
            lastDeliveredSeq: me?.lastDeliveredSeq ?? 0,
            lastMessage: preview(lastOf.get(c.id)),
            updatedAt: c.updatedAt.toISOString(),
          };
        }),
      cursor: tail === undefined ? (cursor ?? null) : encodeCursor(tail.updatedAt, tail.id),
      hasMore: rows.length > limit,
    };
  }

  /**
   * D-81 realtime `sync` (socket event + `GET /vet/me/sync`, `GET /vet/doctor/sync`): conversations
   * and consults changed since `since` (the `now` of the previous answer; null = first sync).
   * `rings` (live incoming calls) arrive with RTC (P4). Each list pages at 100 (`hasMore`): page
   * the rest with `/chat/sync` and the consult lists.
   */
  async syncAll(viewer: ChatViewer, since: Date | null) {
    const now = new Date();
    const from = since === null ? null : new Date(since.getTime() - SYNC_OVERLAP_MS);
    const [conversations, consults, rings] = await Promise.all([
      this.sync(viewer, from === null ? undefined : encodeCursor(from, FIRST_ID), MESSAGES_PAGE),
      this.deps.consultationsService.changedSince(viewer, from, MESSAGES_PAGE),
      this.deps.rtcService?.ringsFor(viewer.userId) ?? [],
    ]);
    return { now: now.toISOString(), conversations, consults, rings };
  }

  // ── write ──

  /**
   * Send (WS `message.send` or REST fallback). Idempotent per (conversation, sender,
   * clientMessageId): a retry returns the stored message with `replayed: true`.
   */
  async send(viewer: ChatViewer, conversationId: string, input: SendInput) {
    const { conv } = await this.open(viewer, conversationId, 'write');
    const body = input.body?.trim() ?? '';
    const receipts = input.attachments ?? [];
    if (body === '' && receipts.length === 0)
      throw invalid('body', 'a message needs text or at least one file');
    const files = receipts.map((r, i) => {
      const f = this.deps.mediaClient.verify(
        r,
        viewer.userId,
        `attachments.${String(i)}`,
        'vet_clinical',
      );
      return {
        kind: KIND_OF[f.kind],
        mediaKey: f.key,
        mime: f.mime,
        sizeBytes: f.size,
        fileName: f.fileName,
      };
    });
    const out = await this.deps.runInTransaction(async (tx) => {
      if (!(await this.repo.lockConversation(tx, conv.id))) throw new NotFoundError('Conversation');
      const prior = await this.repo.messageByClientId(
        tx,
        conv.id,
        viewer.userId,
        input.clientMessageId,
      );
      if (prior !== null) return { message: prior, replayed: true };
      // Checked under the lock so a retry of an old message still replays after the window.
      const window = await this.dmWindow(conv);
      if (!window.open)
        throw conflict(
          'DM_WINDOW_CLOSED',
          'Messaging is closed; book a consultation to talk to this vet again',
        );
      const seq = await this.repo.nextSeq(tx, conv.id);
      const message = await this.repo.createMessage(tx, {
        conversationId: conv.id,
        seq,
        senderUserId: viewer.userId,
        senderRole: viewer.role,
        kind: files.length > 0 ? 'MEDIA' : 'TEXT',
        body: body === '' ? null : body,
        clientMessageId: input.clientMessageId,
      });
      await this.repo.createAttachments(
        tx,
        files.map((f) => ({ ...f, messageId: message.id, conversationId: conv.id })),
      );
      await this.repo.bumpReceipts(tx, conv.id, viewer.userId, seq, seq);
      if (viewer.role === 'VET')
        await this.deps.consultationsService.touchVetActivityForPair(tx, conv.farmId, conv.vetId);
      await this.fanOut(tx, conv.id, viewer.userId, message);
      return { message, replayed: false };
    });
    if (!out.replayed) this.deps.realtimeService.wake();
    const [view] = await this.views([out.message], viewer);
    return { message: view, replayed: out.replayed };
  }

  /** ✓✓ delivered / read up to `seq` (monotonic; clamped to lastSeq). */
  async receipt(
    viewer: ChatViewer,
    conversationId: string,
    type: 'DELIVERED' | 'READ',
    seq: number,
  ) {
    const { conv } = await this.open(viewer, conversationId, 'read');
    const result = await this.deps.runInTransaction(async (tx) => {
      const current = await this.repo.conversationById(conv.id, tx);
      const upTo = Math.min(seq, current?.lastSeq ?? 0);
      const r = await this.repo.bumpReceipts(
        tx,
        conv.id,
        viewer.userId,
        upTo,
        type === 'READ' ? upTo : 0,
      );
      if (r === null) throw new NotFoundError('Conversation');
      if (r.after.d !== r.before.d || r.after.r !== r.before.r) {
        await this.repo.touchConversation(tx, conv.id);
        await this.deps.realtimeService.push(tx, [
          {
            room: rooms.conversation(conv.id),
            event: 'receipt',
            data: {
              conversationId: conv.id,
              userId: viewer.userId,
              role: viewer.role,
              lastDeliveredSeq: r.after.d,
              lastReadSeq: r.after.r,
            },
          },
        ]);
        return { ...r.after, changed: true };
      }
      return { ...r.after, changed: false };
    });
    if (result.changed) this.deps.realtimeService.wake();
    return { conversationId: conv.id, lastDeliveredSeq: result.d, lastReadSeq: result.r };
  }

  /** Typing: ephemeral (never stored), to the others in the room only. */
  async typing(
    viewer: ChatViewer,
    conversationId: string,
    state: 'start' | 'stop',
    connId: string,
  ) {
    const { conv } = await this.open(viewer, conversationId, 'read');
    this.deps.realtimeService.publishNow({
      room: rooms.conversation(conv.id),
      event: 'typing',
      data: { conversationId: conv.id, role: viewer.role, state },
      except: connId,
    });
  }

  // ── for other features (through index.ts) ──

  /**
   * A system card (CONSULT_BOOKED, CALL_ENDED, RX_ISSUED, LAB_UPDATE) in the caller's
   * transaction: creates the conversation / participants when needed. Returns the conversation id.
   */
  async postCard(tx: Tx, pair: ChatPair, card: SystemCard, consultationId: string | null) {
    const conv = await this.ensure(tx, pair);
    if (!(await this.repo.lockConversation(tx, conv.id))) throw new NotFoundError('Conversation');
    const seq = await this.repo.nextSeq(tx, conv.id);
    const message = await this.repo.createMessage(tx, {
      conversationId: conv.id,
      seq,
      kind: 'SYSTEM_CARD',
      cardType: card.type,
      card: card.data as object,
      consultationId,
    });
    await this.fanOut(tx, conv.id, null, message);
    return conv.id;
  }

  /**
   * Offline push job (BullMQ, ~20 s after a message): skip when the user has no access any more
   * or already received everything; else emit "N new messages". `reschedule` = more arrived while
   * this ran (the job id is free again once it completes, #46).
   */
  async offlineCheck(conversationId: string, userId: string): Promise<{ reschedule: boolean }> {
    const [conv, me] = await Promise.all([
      this.repo.conversationById(conversationId),
      this.repo.participant(conversationId, userId),
    ]);
    if (conv === null || me?.revokedAt !== null) return { reschedule: false };
    if (me.role === 'FARMER') {
      try {
        await this.deps.farmAccess.require(userId, conv.farmId);
      } catch {
        return { reschedule: false };
      }
    }
    if (me.lastDeliveredSeq >= conv.lastSeq) return { reschedule: false };
    const vetApp =
      me.role === 'VET'
        ? (await this.deps.vetsService.briefs([conv.vetId])).get(conv.vetId)?.linkedUserType
        : undefined;
    await this.deps.runInTransaction((tx) =>
      emitVetEvent(
        tx,
        VET_EVENTS.chatMessageUnread,
        {
          conversationId,
          userId,
          role: me.role,
          unread: Math.max(1, conv.lastSeq - me.lastReadSeq),
          lastSeq: conv.lastSeq,
          ...(me.role === 'VET' ? { recipientApp: vetApp === 'VET' ? 'VET' : 'INTERNAL' } : {}),
        },
        `chat:${conversationId}`,
      ),
    );
    const after = await this.repo.conversationById(conversationId);
    return { reschedule: (after?.lastSeq ?? 0) > conv.lastSeq };
  }

  // ── shared steps ──

  /**
   * The conversation + the viewer's participant row, after the access check: a farmer through
   * FarmAccess on its farm (another farm → 404), a vet on their own conversations; revoked → 404.
   */
  async open(viewer: ChatViewer, conversationId: string, mode: 'read' | 'write') {
    const [conv, me] = await Promise.all([
      this.repo.conversationById(conversationId),
      this.repo.participant(conversationId, viewer.userId),
    ]);
    if (conv === null || me?.role !== viewer.role || me.revokedAt !== null)
      throw new NotFoundError('Conversation');
    if (viewer.role === 'FARMER') {
      try {
        await this.deps.farmAccess.require(viewer.userId, conv.farmId, mode);
      } catch (err) {
        if (err instanceof NotFoundError) throw new NotFoundError('Conversation');
        throw err;
      }
    } else {
      const vet = await this.deps.vetsService.vetOfUser(viewer.userId);
      if (vet.id !== conv.vetId) throw new NotFoundError('Conversation');
    }
    return { conv, me: me };
  }

  private async ensure(tx: Tx, pair: ChatPair) {
    const conv = await this.repo.ensureConversation(tx, pair.farmId, pair.vetId);
    await this.repo.ensureParticipant(tx, conv.id, pair.farmerUserId, 'FARMER');
    const vetUser = (await this.deps.vetsService.briefs([pair.vetId])).get(pair.vetId)?.userId;
    if (vetUser != null) await this.repo.ensureParticipant(tx, conv.id, vetUser, 'VET');
    return conv;
  }

  /** message.new to the room, chat.updated to the others' user rooms, offline push for them. */
  private async fanOut(tx: Tx, conversationId: string, senderUserId: string | null, m: MessageRow) {
    const others = (await this.repo.participantsOf(conversationId, tx)).filter(
      (p) => p.revokedAt === null && p.userId !== senderUserId,
    );
    const [view] = await this.views([m], null);
    const pushes: Push[] = [
      { room: rooms.conversation(conversationId), event: 'message.new', data: view },
      ...others.map((p) => ({
        room: rooms.user(p.userId),
        event: 'chat.updated',
        data: { conversationId, lastSeq: m.seq, preview: preview(m) },
      })),
    ];
    await this.deps.realtimeService.push(tx, pushes);
    await this.deps.realtimeService.offlinePush(
      tx,
      conversationId,
      others.map((p) => p.userId),
    );
  }

  /** Messages as the app shows them (attachments with 5-minute signed URLs). */
  private async views(rows: readonly MessageRow[], viewer: ChatViewer | null) {
    const atts = await this.repo.attachmentsOf(rows.map((m) => m.id));
    const urls = await this.deps.mediaClient.signRead(atts.map((a) => a.mediaKey));
    return rows.map((m) => ({
      messageId: m.id,
      conversationId: m.conversationId,
      seq: m.seq,
      kind: m.kind,
      sender: m.senderUserId === null ? null : { userId: m.senderUserId, role: m.senderRole },
      mine: viewer !== null && m.senderUserId === viewer.userId,
      body: m.body,
      card: m.cardType === null ? null : { type: m.cardType, ...(m.card as object) },
      attachments: atts
        .filter((a) => a.messageId === m.id)
        .map((a) => ({
          id: a.id,
          kind: a.kind,
          mime: a.mime,
          sizeBytes: a.sizeBytes,
          fileName: a.fileName,
          url: urls[a.mediaKey] ?? null,
        })),
      consultationId: m.consultationId,
      clientMessageId: m.clientMessageId,
      createdAt: m.createdAt.toISOString(),
    }));
  }

  /** Messaging stays open `dmWindowDays` after the last consult (booked slot / end / creation). */
  private async dmWindow(conv: ConversationRow) {
    const [last, s] = await Promise.all([
      this.deps.consultationsService.latestConsulted(conv.farmId, conv.vetId),
      this.deps.settingsService.snapshot(),
    ]);
    if (last === null) return { open: false, until: null };
    const anchor = last.endedAt ?? last.slotStart ?? last.createdAt;
    const until = new Date(anchor.getTime() + s.dmWindowDays * 86_400_000);
    return { open: until.getTime() > Date.now(), until };
  }

  /** Farms the viewer may read (farmers: FarmAccess per farm, cached; vets: all of their own). */
  private async allowedFarms(viewer: ChatViewer, convs: readonly { farmId: string }[]) {
    const farms = [...new Set(convs.map((c) => c.farmId))];
    if (viewer.role === 'VET') return new Set(farms);
    const ok = await Promise.all(
      farms.map((f) =>
        this.deps.farmAccess.require(viewer.userId, f).then(
          () => f,
          () => null,
        ),
      ),
    );
    return new Set(ok.filter((f): f is string => f !== null));
  }
}
