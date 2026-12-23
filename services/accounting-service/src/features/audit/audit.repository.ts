import { type Tx, cursorArgs } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { ActorRef } from '../../shared/helpers.js';

export const AUDIT_TARGETS = [
  'account',
  'party',
  'voucher',
  'period',
  'reopen_request',
  'settings',
  'rule',
  'sync',
  'issue',
  'document',
  'bill',
  'bill_payment',
  'bank_account',
  'bank_line',
  'tax_payment',
  'gst_2b',
  'close_exception',
  'ca_pack',
] as const;

export interface AuditEntry {
  action: string;
  targetType: (typeof AUDIT_TARGETS)[number];
  targetId: string;
  before?: object | null;
  after?: object | null;
  reason?: string | null;
}

export interface AuditQuery {
  targetType?: string;
  targetId?: string;
  cursor?: string;
  limit: number;
}

/** before / after as JSON (BigInt → string, Date → ISO). */
const json = (v: object | null | undefined): Prisma.InputJsonValue | undefined =>
  v === null || v === undefined
    ? undefined
    : (JSON.parse(
        JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x)),
      ) as Prisma.InputJsonValue);

/** Only place that touches `acc_audit_log` (append-only: INSERT only, trigger-enforced). */
export class AuditRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  /** One row IN the same transaction as the change it records. */
  async record(tx: Tx, actor: ActorRef, entry: AuditEntry): Promise<void> {
    await tx.accAuditLog.create({
      data: {
        actorUserId: actor.userId,
        action: entry.action,
        targetType: entry.targetType,
        targetId: entry.targetId,
        before: json(entry.before),
        after: json(entry.after),
        reason: entry.reason ?? null,
        ip: actor.ip,
        requestId: actor.requestId,
      },
    });
  }

  /** History of one record, oldest first (detail pages). */
  history(targetId: string) {
    return this.deps.db.accAuditLog.findMany({
      where: { targetId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 50,
      select: { action: true, actorUserId: true, reason: true, createdAt: true },
    });
  }

  list(q: AuditQuery) {
    return this.deps.db.accAuditLog.findMany({
      where: { targetType: q.targetType, targetId: q.targetId },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    });
  }
}
