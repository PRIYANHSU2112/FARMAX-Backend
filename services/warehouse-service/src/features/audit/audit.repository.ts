import { type Tx, withPrismaErrors } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Actor, AuditEntry, AuditTarget } from './audit.types.js';

/** Only place that touches `warehouse_audit_log` (append-only: INSERT only, trigger-enforced). */
export class AuditRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  async insert(tx: Tx, actor: Actor, entry: AuditEntry): Promise<void> {
    await tx.wmsAuditLog.create({
      data: {
        actorUserId: actor.userId,
        action: entry.action,
        targetType: entry.targetType,
        targetId: entry.targetId,
        before: entry.before ?? undefined,
        after: entry.after ?? undefined,
        reason: entry.reason ?? null,
        ip: actor.ip,
        requestId: actor.requestId,
      },
    });
  }

  /** Rows about some targets, newest first (keyset on id). */
  forTargets(targetIds: readonly string[], before: string | null, limit: number) {
    if (targetIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsAuditLog.findMany({
        where: {
          targetId: { in: [...new Set(targetIds)] },
          ...(before === null ? {} : { id: { lt: before } }),
        },
        select: {
          id: true,
          actorUserId: true,
          action: true,
          targetType: true,
          targetId: true,
          after: true,
          reason: true,
          createdAt: true,
        },
        orderBy: { id: 'desc' },
        take: limit + 1,
      }),
    );
  }

  /** Rows of some target types, newest first (keyset on id). */
  forTypes(types: readonly AuditTarget[], before: string | null, limit: number) {
    return withPrismaErrors(() =>
      this.db.wmsAuditLog.findMany({
        where: {
          targetType: { in: [...types] },
          ...(before === null ? {} : { id: { lt: before } }),
        },
        select: {
          id: true,
          actorUserId: true,
          action: true,
          targetType: true,
          targetId: true,
          before: true,
          after: true,
          reason: true,
          createdAt: true,
        },
        orderBy: { id: 'desc' },
        take: limit + 1,
      }),
    );
  }

  /** D-78 N20 / N25: rows of some target types (optionally only these targets), newest first, page + total. */
  async search(
    f: {
      types: readonly string[] | null;
      targetIds: readonly string[] | null;
      from?: Date;
      to?: Date;
      actorId?: string;
      /** D-78 N25: only rows by these people. */
      actorIds?: readonly string[];
    },
    limit: number,
    offset: number,
  ) {
    const where = {
      ...(f.types === null ? {} : { targetType: { in: [...f.types] } }),
      ...(f.targetIds === null ? {} : { targetId: { in: [...f.targetIds] } }),
      ...(f.actorId === undefined
        ? f.actorIds === undefined
          ? {}
          : { actorUserId: { in: [...f.actorIds] } }
        : { actorUserId: f.actorId }),
      ...(f.from === undefined && f.to === undefined
        ? {}
        : { createdAt: { ...(f.from === undefined ? {} : { gte: f.from }), ...(f.to === undefined ? {} : { lt: f.to }) } }),
    };
    const [rows, total] = await Promise.all([
      withPrismaErrors(() =>
        this.db.wmsAuditLog.findMany({
          where,
          select: { id: true, actorUserId: true, action: true, targetType: true, targetId: true, reason: true, createdAt: true },
          orderBy: { id: 'desc' },
          skip: offset,
          take: limit + 1,
        }),
      ),
      withPrismaErrors(() => this.db.wmsAuditLog.count({ where, take: 10_001 })),
    ]);
    return { rows, total };
  }
}
