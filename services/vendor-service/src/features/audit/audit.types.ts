/** What a settlement audit row is about. */
export type AuditTarget = 'term' | 'payable' | 'deduction' | 'run' | 'reversal' | 'statement' | 'payee' | 'exposure';

export interface AuditEntry {
  action: string;
  targetType: AuditTarget;
  targetId: string;
  before?: object | null;
  after?: object | null;
  reason?: string | null;
}

/** Who did it, from where. `userId` null = a system actor (an event, a job). */
export interface Actor {
  userId: string | null;
  ip: string | null;
  requestId: string | null;
}

export const SYSTEM_ACTOR: Actor = { userId: null, ip: null, requestId: null };

/** One audit row as detail pages show it. */
export interface HistoryItem {
  action: string;
  actorUserId: string | null;
  reason: string | null;
  after: unknown;
  createdAt: Date;
}
