/** Enum value lists of the rtc feature (same order as the Prisma enums; drift-tested). */
export const RTC_MODES = ['VOICE', 'VIDEO'] as const;
export type RtcMode = (typeof RTC_MODES)[number];

export const RTC_SESSION_STATUSES = [
  'RINGING',
  'CONNECTED',
  'ENDED',
  'MISSED',
  'DECLINED',
  'BUSY',
  'CANCELLED',
  'FAILED',
] as const;
export type RtcSessionStatus = (typeof RTC_SESSION_STATUSES)[number];

export const RTC_PARTICIPANT_STATES = ['RINGING', 'JOINED', 'LEFT'] as const;
export type RtcParticipantState = (typeof RTC_PARTICIPANT_STATES)[number];

export const LIVE_RTC: readonly RtcSessionStatus[] = ['RINGING', 'CONNECTED'];
export type RtcEnd = Exclude<RtcSessionStatus, 'RINGING' | 'CONNECTED'>;

/** Unanswered rings: each counts against the caller's attempts for that mode (D-81 decision 11). */
export const UNANSWERED: readonly RtcSessionStatus[] = ['MISSED', 'DECLINED', 'BUSY'];

/** Consult statuses a call may run in (BOOKED only near its slot). Leaving them ends a live call. */
export const CALLABLE_CONSULT = new Set(['ASSIGNED', 'IN_PROGRESS', 'BOOKED']);

/** A participant with no heartbeat for this long is gone (the app sends one every 30 s). */
export const HEARTBEAT_TTL_SECONDS = 90;

/** Agora channel events (NCS): who joined or left, and the channel closing. */
export const AGORA_JOIN = new Set([103, 105]);
export const AGORA_LEAVE = new Set([104, 106]);
export const AGORA_CHANNEL_DESTROY = 102;

/** One side of a call: the consult's farmer or its vet. */
export interface RtcViewer {
  userId: string;
  role: 'FARMER' | 'VET';
}
