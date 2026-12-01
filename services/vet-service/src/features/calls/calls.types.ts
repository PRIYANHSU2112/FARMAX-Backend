/** Enum value lists of the calls feature (same order as the Prisma enums; drift-tested). */
export const CALL_PROVIDERS = ['MOCK'] as const;

export const CALL_STATUSES = [
  'INITIATING',
  'RINGING',
  'IN_PROGRESS',
  'COMPLETED',
  'NO_ANSWER',
  'BUSY',
  'FAILED',
] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];

/** A session still ringing / talking: a second call is refused (409 CALL_IN_PROGRESS). */
export const LIVE_CALL: readonly CallStatus[] = ['INITIATING', 'RINGING', 'IN_PROGRESS'];

/** Out-of-order guard: a webhook only moves a session to a higher rank. */
export const CALL_RANK: Record<CallStatus, number> = {
  INITIATING: 0,
  RINGING: 1,
  IN_PROGRESS: 2,
  COMPLETED: 3,
  NO_ANSWER: 3,
  BUSY: 3,
  FAILED: 3,
};

/** Vendor-neutral webhook event → session status. */
export const STATUS_OF_EVENT = {
  RINGING: 'RINGING',
  ANSWERED: 'IN_PROGRESS',
  COMPLETED: 'COMPLETED',
  NO_ANSWER: 'NO_ANSWER',
  BUSY: 'BUSY',
  FAILED: 'FAILED',
} as const satisfies Record<string, CallStatus>;
