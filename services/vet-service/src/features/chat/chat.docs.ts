import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_DOCTOR, AUTH_FARMER, doctorTag, farmerTag } from '../../docs/shared.js';
import { CHAT_ROLES, MESSAGE_KINDS, SYSTEM_CARD_TYPES } from './chat.types.js';

export const CHAT_AREA = 'Chat';
const tag = farmerTag(CHAT_AREA);
const dTag = doctorTag(CHAT_AREA);

const VetSchema = Joi.object({
  vetId: Joi.string().required(),
  name: Joi.string().allow(null).required(),
  photoUrl: Joi.string().allow(null).required(),
  degrees: Joi.array().items(Joi.string()).required(),
  title: Joi.string().allow(null).required(),
});

const PreviewSchema = Joi.object({
  seq: Joi.number().integer().required(),
  kind: Joi.string()
    .valid(...MESSAGE_KINDS)
    .required(),
  text: Joi.string().allow('').required(),
  senderRole: Joi.string()
    .valid(...CHAT_ROLES)
    .allow(null)
    .required(),
  at: Joi.string().isoDate().required(),
}).allow(null);

/** One message (bubble or system card). */
export const MessageSchema = Joi.object({
  messageId: Joi.string().required(),
  conversationId: Joi.string().required(),
  seq: Joi.number()
    .integer()
    .required()
    .description('Gap-free per conversation; dedupe + gap detection key'),
  kind: Joi.string()
    .valid(...MESSAGE_KINDS)
    .required(),
  sender: Joi.object({ userId: Joi.string(), role: Joi.string().valid(...CHAT_ROLES) })
    .allow(null)
    .required(),
  mine: Joi.boolean().required(),
  body: Joi.string().allow(null).required(),
  card: Joi.object({ type: Joi.string().valid(...SYSTEM_CARD_TYPES) })
    .unknown(true)
    .allow(null)
    .required()
    .description(
      'CONSULT_BOOKED {consultationId, consultNo, mode, slotStart} · CALL_ENDED {consultationId, connectedSec, mode?} ("Call ended · 08:42" → Rate Consult / Get Summary) · CALL_MISSED {consultationId, mode, outcome (MISSED | DECLINED | BUSY), by (FARMER | VET)} (D-81 in-app calls) · RX_ISSUED / LAB_UPDATE (phases 5 / 7)',
    ),
  attachments: Joi.array()
    .items(
      Joi.object({
        id: Joi.string(),
        kind: Joi.string().valid('IMAGE', 'VIDEO', 'PDF'),
        mime: Joi.string(),
        sizeBytes: Joi.number().integer(),
        fileName: Joi.string().allow(null),
        url: Joi.string().allow(null).description('5-minute signed URL'),
      }),
    )
    .required(),
  consultationId: Joi.string().allow(null).required(),
  clientMessageId: Joi.string().allow(null).required(),
  createdAt: Joi.string().isoDate().required(),
}).meta({ className: 'VetChatMessage' });

/** "Chat" screen header. */
export const HeaderSchema = Joi.object({
  conversationId: Joi.string().required(),
  farmId: Joi.string().required(),
  vet: VetSchema.keys({
    replyTimeMinutes: Joi.valid(null)
      .required()
      .description('"Usually replies in N min" — Future (nightly rollup, phase 8)'),
  }).required(),
  lastSeq: Joi.number().integer().required(),
  unread: Joi.number().integer().required(),
  me: Joi.object({
    lastDeliveredSeq: Joi.number().integer(),
    lastReadSeq: Joi.number().integer(),
  }).required(),
  other: Joi.object({
    role: Joi.string().valid(...CHAT_ROLES),
    lastDeliveredSeq: Joi.number().integer(),
    lastReadSeq: Joi.number().integer(),
  })
    .allow(null)
    .required()
    .description("The other side's receipts (✓ sent, ✓✓ delivered, blue ✓✓ read)"),
  liveConsult: Joi.object({
    consultationId: Joi.string(),
    status: Joi.string(),
    mode: Joi.string(),
  })
    .allow(null)
    .required(),
  canCall: Joi.boolean().required().description('Call button → POST /consultations/{id}/call-me'),
  canMessage: Joi.boolean().required(),
  messagingOpenUntil: Joi.string().isoDate().allow(null).required(),
}).meta({ className: 'VetChatHeader' });

export const ConversationCardSchema = Joi.object({
  conversationId: Joi.string().required(),
  farmId: Joi.string().required(),
  vet: VetSchema.required(),
  lastMessage: PreviewSchema.required(),
  unread: Joi.number().integer().required(),
  lastConsult: Joi.object({
    consultationId: Joi.string(),
    consultNo: Joi.string(),
    status: Joi.string(),
    at: Joi.string().isoDate(),
  })
    .allow(null)
    .required(),
  updatedAt: Joi.string().isoDate().required(),
}).meta({ className: 'VetChatConversation' });

const HistorySchema = Joi.object({
  conversationId: Joi.string().required(),
  lastSeq: Joi.number().integer().required(),
  hasMore: Joi.boolean().required(),
  messages: Joi.array().items(MessageSchema).required(),
}).meta({ className: 'VetChatHistory' });

const SendResultSchema = Joi.object({
  message: MessageSchema.required(),
  replayed: Joi.boolean().required(),
}).meta({ className: 'VetChatSent' });

const ReceiptResultSchema = Joi.object({
  conversationId: Joi.string().required(),
  lastDeliveredSeq: Joi.number().integer().required(),
  lastReadSeq: Joi.number().integer().required(),
});

const SyncSchema = Joi.object({
  items: Joi.array()
    .items(
      Joi.object({
        conversationId: Joi.string(),
        lastSeq: Joi.number().integer(),
        unread: Joi.number().integer(),
        lastReadSeq: Joi.number().integer(),
        lastDeliveredSeq: Joi.number().integer(),
        lastMessage: PreviewSchema,
        updatedAt: Joi.string().isoDate(),
      }),
    )
    .required(),
  cursor: Joi.string().allow(null).required().description('Send it back next time'),
  hasMore: Joi.boolean().required(),
}).meta({ className: 'VetChatSync' });

const TokenSchema = Joi.object({
  token: Joi.string().required(),
  expiresIn: Joi.number().integer().required(),
  path: Joi.string().required().description('`/v1/vet/chat/ws?token=…` (single use, 60 s)'),
});

const RealtimeTokenSchema = Joi.object({
  token: Joi.string().required().description('Send as `auth.token` (single use, 60 s)'),
  expiresIn: Joi.number().integer().required(),
  path: Joi.string().required().description('Socket.IO `path` option: `/v1/vet/socket.io`'),
}).meta({ className: 'VetRealtimeToken' });

const SyncAllSchema = Joi.object({
  now: Joi.string().isoDate().required().description('Send it back as `since` next time'),
  conversations: SyncSchema.required(),
  consults: Joi.object({
    items: Joi.array()
      .items(
        Joi.object({
          consultationId: Joi.string(),
          consultNo: Joi.string(),
          status: Joi.string(),
          mode: Joi.string(),
          slotStart: Joi.string().isoDate().allow(null),
          updatedAt: Joi.string().isoDate(),
        }),
      )
      .required(),
    hasMore: Joi.boolean().required(),
  }).required(),
  rings: Joi.array()
    .items(Joi.object())
    .required()
    .description('Live incoming calls (RTC, P4); [] until then'),
}).meta({ className: 'VetRealtimeSync' });

const REALTIME =
  'Socket.IO 4 (`path: "/v1/vet/socket.io"`, `transports: ["websocket"]`, `auth: cb => cb({token})` so every reconnect fetches a new token from this route). Events are the frames of the chat socket with Socket.IO acks `{ok: true, data}` / `{ok: false, error: {code, message, details?}}`, plus `sync {since?}` (same answer as GET …/sync). Server events: `ready`, `message.new`, `receipt`, `typing`, `chat.updated`, `consult.status`, `queue.updated`, `queue.requeued` (a consult left you; you also leave its room), `call.status`, `session.revoked` (then disconnect). Events can repeat or arrive out of order: keep the newest by `seq` (messages) / `at` (consult.status), and call `sync` after a reconnect or a seq gap. Connection-state recovery is off: `sync` is the catch-up.';

const SOCKET =
  'Frames (`{id?, type, data}`; replies `ack` / `error`): `conv.subscribe {conversationId, afterSeq?}` → header + up to 100 messages after afterSeq + hasMore (page with REST until done) · `message.send {conversationId, clientMessageId, body?, attachments?}` → `{message, replayed}` · `message.delivered` / `message.read {conversationId, seq}` · `typing {conversationId, state}` (1 per 3 s, never stored, not echoed) · `consult.subscribe {consultationId}` · `queue.subscribe` (vets) · `presence.heartbeat` (vets). Pushes: `message.new`, `receipt`, `typing`, `chat.updated` (your user room), `consult.status`, `call.status`, `queue.updated`. Delivery is at least once: dedupe by (conversationId, seq); if a push has seq > lastSeq + 1, re-sync with `afterSeq`. Files never go over the socket: upload to media-service (`purpose=vet_clinical`) and send the receipt.';

const ERRORS = [404, 409, 422] as const;

export const chatDocs = {
  doctors: {
    tag,
    summary: 'My doctors (consulted vets + chats)',
    description:
      'Chat list (onboarding screen 59): every vet you consulted, with the last message, unread count and the last consult. Newest activity first.',
    auth: AUTH_FARMER,
    success: {
      status: 200,
      description: 'Conversations',
      data: Joi.array().items(ConversationCardSchema),
    },
  },
  start: {
    tag,
    summary: 'Start (or open) a chat with a vet',
    description:
      'One conversation per farm and vet (get-or-create). Only with a vet this farm has consulted (409 `NOT_CONSULTED`). A booked consult opens it automatically with a CONSULT_BOOKED card.',
    auth: AUTH_FARMER,
    errors: ERRORS,
    success: { status: 200, description: 'Header', data: HeaderSchema },
  },
  header: {
    tag,
    summary: 'Chat header',
    description:
      'Vet (photo, name, "usually replies in" = Future), receipts of both sides, the live consult (call button), whether messaging is open (`dmWindowDays` after the last consult).',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Header', data: HeaderSchema },
  },
  history: {
    tag,
    summary: 'Messages (history / catch-up)',
    description:
      '`afterSeq` = catch-up after a reconnect (ascending; page until `hasMore` is false); `beforeSeq` = scroll back; neither = the latest page. PostgreSQL is the source of truth.',
    auth: AUTH_FARMER,
    errors: [404, 422],
    success: { status: 200, description: 'Page', data: HistorySchema },
  },
  send: {
    tag,
    summary: 'Send a message (REST fallback of the socket)',
    description:
      'Same as the socket frame `message.send`. Idempotent per `clientMessageId` (`replayed: true` on a retry). Text up to 4000 characters and/or up to 5 files. Closed messaging → 409 `DM_WINDOW_CLOSED`.',
    auth: AUTH_FARMER,
    errors: ERRORS,
    success: { status: 200, description: 'Sent', data: SendResultSchema },
  },
  receipt: {
    tag,
    summary: 'Delivered / read receipt (REST fallback)',
    description: 'Monotonic: a lower seq never moves a receipt back; clamped to the last message.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Receipts', data: ReceiptResultSchema },
  },
  sync: {
    tag,
    summary: 'Offline catch-up of all chats',
    description:
      'Conversations changed since `cursor` (new messages or receipts), oldest first. Call it on app start / reconnect, then open each with `afterSeq`.',
    auth: AUTH_FARMER,
    errors: [422],
    success: { status: 200, description: 'Changes', data: SyncSchema },
  },
  token: {
    tag,
    summary: 'Chat socket connect token',
    description: `Single-use, 60 s. Then open \`wss://…/v1/vet/chat/ws?token=…\`. ${SOCKET}`,
    auth: AUTH_FARMER,
    rateLimit: '20 per user per minute',
    success: { status: 200, description: 'Token', data: TokenSchema },
  },
  realtimeToken: {
    tag,
    summary: 'Realtime (Socket.IO) connect token',
    description: `FarmX farmer app. Single-use, 60 s. ${REALTIME}`,
    auth: AUTH_FARMER,
    rateLimit: '20 per user per minute',
    success: { status: 200, description: 'Token', data: RealtimeTokenSchema },
  },
  syncAll: {
    tag,
    summary: 'Catch up after offline (chats + consults)',
    description:
      'What changed since `since` (the `now` of your previous answer; leave it out the first time): conversations (then open each with `afterSeq`) and consults. Each list pages at 100 (`hasMore`).',
    auth: AUTH_FARMER,
    errors: [422],
    success: { status: 200, description: 'Changes', data: SyncAllSchema },
  },
  socket: {
    tag,
    summary: 'Chat WebSocket',
    description: `WebSocket upgrade only (plain HTTP answers 426). ${SOCKET}`,
    public: true,
    success: { status: 200, description: 'Never returned (426 without an upgrade)' },
  },
  dConversations: {
    tag: dTag,
    summary: 'My chats (patients)',
    description: 'Conversations with the farms you consulted, newest activity first.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    success: {
      status: 200,
      description: 'Conversations',
      data: Joi.array().items(ConversationCardSchema),
    },
  },
  dHeader: {
    tag: dTag,
    summary: 'Chat header',
    description: "Your own conversations only (another vet's → 404).",
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404],
    success: { status: 200, description: 'Header', data: HeaderSchema },
  },
  dHistory: {
    tag: dTag,
    summary: 'Messages',
    description: 'As for farmers (afterSeq / beforeSeq / latest).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 422],
    success: { status: 200, description: 'Page', data: HistorySchema },
  },
  dSend: {
    tag: dTag,
    summary: 'Send a message',
    description:
      'Idempotent per clientMessageId. During a live consult it counts as vet activity (the auto-end job will not mark a no-show).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: ERRORS,
    success: { status: 200, description: 'Sent', data: SendResultSchema },
  },
  dReceipt: {
    tag: dTag,
    summary: 'Delivered / read receipt',
    description: 'Monotonic.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404],
    success: { status: 200, description: 'Receipts', data: ReceiptResultSchema },
  },
  dSync: {
    tag: dTag,
    summary: 'Offline catch-up of all chats',
    description: 'As for farmers.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [422],
    success: { status: 200, description: 'Changes', data: SyncSchema },
  },
  dRealtimeToken: {
    tag: dTag,
    summary: 'Realtime (Socket.IO) connect token (vet)',
    description: `FarmX Vet app: open the socket on start and keep it while signed in. Tag \`vet\` (queue.subscribe, presence.heartbeat). ${REALTIME}`,
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    rateLimit: '20 per user per minute',
    success: { status: 200, description: 'Token', data: RealtimeTokenSchema },
  },
  dSyncAll: {
    tag: dTag,
    summary: 'Catch up after offline (chats + consults)',
    description:
      'FarmX Vet app: on start and after every reconnect (the socket `sync` event answers the same). Conversations and your consults changed since `since`.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [422],
    success: { status: 200, description: 'Changes', data: SyncAllSchema },
  },
  dToken: {
    tag: dTag,
    summary: 'Chat socket connect token (vet)',
    description: `Tag \`vet\` (queue.subscribe, presence.heartbeat allowed). ${SOCKET}`,
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    success: { status: 200, description: 'Token', data: TokenSchema },
  },
} satisfies Record<string, RouteDocs>;
