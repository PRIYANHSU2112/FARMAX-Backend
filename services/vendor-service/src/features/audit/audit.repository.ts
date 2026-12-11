import type { Tx } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { Actor, AuditEntry } from './audit.types.js';

/** before / after as JSON (BigInt → string, Date → ISO). */
const json = (v: object | null | undefined): Prisma.InputJsonValue | undefined =>
  v === null || v === undefined
    ? undefined
    : (JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x))) as Prisma.InputJsonValue);

/** Only place that touches `vendor_audit_log` (append-only: INSERT only, trigger-enforced). */
export class AuditRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  async insert(tx: Tx, actor: Actor, entry: AuditEntry): Promise<void> {
    await tx.vndAuditLog.create({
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
  history(targetId: string, limit = 50) {
    return this.deps.db.vndAuditLog.findMany({
      where: { targetId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { action: true, actorUserId: true, reason: true, after: true, createdAt: true },
    });
  }

  /** Whether an action was already recorded for a target (once-per-day alerts), in the caller's tx. */
  async exists(tx: Tx, targetId: string, action: string): Promise<boolean> {
    return (await tx.vndAuditLog.findFirst({ where: { targetId, action }, select: { id: true } })) !== null;
  }
}
