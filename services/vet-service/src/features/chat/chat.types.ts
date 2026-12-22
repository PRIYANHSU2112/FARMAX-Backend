/** Enum value lists of the chat feature (same order as the Prisma enums; drift-tested). */
export const MESSAGE_KINDS = ['TEXT', 'MEDIA', 'SYSTEM_CARD'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const SYSTEM_CARD_TYPES = [
  'RX_ISSUED',
  'CALL_ENDED',
  'LAB_UPDATE',
  'CONSULT_BOOKED',
  'CALL_MISSED',
] as const;
export type SystemCardType = (typeof SYSTEM_CARD_TYPES)[number];

export const CHAT_ROLES = ['FARMER', 'VET'] as const;
export type ChatRole = (typeof CHAT_ROLES)[number];

export const OUTBOX_TARGETS = ['REALTIME', 'OFFLINE_PUSH'] as const;

/** Who reads / writes: a farmer (farm access is checked per call) or a vet (own conversations). */
export interface ChatViewer {
  userId: string;
  role: ChatRole;
}

/** Who a conversation is between. */
export interface ChatPair {
  farmId: string;
  vetId: string;
  farmerUserId: string;
}

export interface SendInput {
  clientMessageId: string;
  body?: string;
  /** media-service receipts (purpose vet_clinical). */
  attachments?: string[];
}

export interface HistoryQuery {
  afterSeq?: number;
  beforeSeq?: number;
  limit: number;
}

export interface SystemCard {
  type: SystemCardType;
  data: Record<string, unknown>;
}

export const MESSAGES_PAGE = 100;
