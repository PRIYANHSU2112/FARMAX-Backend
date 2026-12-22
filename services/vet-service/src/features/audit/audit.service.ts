import type { Tx } from '@farmx/database';

import type { AuditRepository } from './audit.repository.js';

/** Who did it: a farmer, a vet, a staff user, or the system (job / event consumer). */
export interface Actor {
  userId: string | null;
  type: 'FARMER' | 'VET' | 'STAFF' | 'SYSTEM';
  requestId?: string | null;
  ip?: string | null;
}

export const SYSTEM: Actor = { userId: null, type: 'SYSTEM' };

export interface AuditEntry {
  action: string;
  targetType:
    | 'shed'
    | 'flock'
    | 'flock_adjustment'
    | 'vet'
    | 'vet_document'
    | 'vet_availability'
    | 'vet_time_off'
    | 'vet_holiday'
    | 'vet_application'
    | 'vet_invite'
    | 'vet_option'
    | 'vet_setting'
    | 'consultation'
    | 'prescription'
    | 'rx_template'
    | 'outside_rx'
    | 'withdrawal_course'
    | 'lab_booking'
    | 'lab_result'
    | 'lab_catalog'
    | 'vet_review';
  targetId: string;
  farmId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
}

/** Keys never written to the audit log (contact data and free text stay out of it). */
const MASKED_KEYS = new Set(['phone', 'phoneNumber', 'email', 'note', 'notes', 'observation']);

/** JSON-safe, masked copy (Dates → ISO strings, Decimals → strings); null / undefined → not stored. */
const masked = (v: unknown): object | undefined => {
  if (v === undefined || v === null) return undefined;
  return JSON.parse(
    JSON.stringify(v, (key, value: unknown) => (MASKED_KEYS.has(key) ? '***' : value)),
  ) as object;
};

/**
 * Append-only audit (D-63). Always written in the SAME transaction as the change, so a change
 * without its audit row can never commit. The table rejects UPDATE / DELETE (trigger).
 */
export class AuditService {
  constructor(private readonly deps: { auditRepository: AuditRepository }) {}

  async record(tx: Tx, actor: Actor, entry: AuditEntry): Promise<void> {
    await this.deps.auditRepository.insert(tx, {
      actorUserId: actor.userId,
      actorType: actor.type,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      farmId: entry.farmId ?? null,
      before: masked(entry.before),
      after: masked(entry.after),
      reason: entry.reason ?? null,
      requestId: actor.requestId ?? null,
      ip: actor.ip ?? null,
    });
  }
}
