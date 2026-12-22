import { isSuperAdmin } from '@farmx/common/auth';
import { ConflictError, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import type { ReprintRequestRow } from './labels.repository.js';

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });

export interface ReprintRequestInput {
  codes: string[];
  reason: string;
  copies?: number;
  format?: 'PDF' | 'ZPL';
  printerId?: string;
}

/**
 * D-78 (D4) label reprint requests: the warehouse panel asks, an approver decides. The approver
 * holds the tier permission GLOBALLY (matrix subject LABEL_REPRINT) and is never the requester.
 * Approve makes the print job in the same transaction; the requester then prints its file.
 */
export class LabelsReprints {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'labelsRepository' | 'labelsPrint' | 'approvalsService' | 'warehousesService' | 'runInTransaction' | 'auditService' | 'authClient'
    >,
  ) {}

  private get repo() {
    return this.deps.labelsRepository;
  }

  async create(caller: Caller, input: ReprintRequestInput) {
    const t = await this.deps.labelsPrint.reprintTarget(caller, input.codes);
    await this.deps.labelsPrint.printable(t.codes, t.warehouseId);
    const copies = input.copies ?? 1;
    const row = await this.deps.runInTransaction(async (tx) => {
      const tier = await this.deps.approvalsService.evaluate('LABEL_REPRINT', { units: t.codes.length * copies, pct: null, value: null }, tx);
      const r = await this.repo.createReprintRequest(tx, {
        warehouseId: t.warehouseId,
        codes: t.codes,
        copies,
        reason: input.reason,
        format: input.format ?? null,
        printerId: input.printerId ?? null,
        approvalTier: tier.tier,
        requiredPermission: tier.permission,
        requestedBy: caller.userId,
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'labels.reprint_requested',
        targetType: 'label_reprint_request',
        targetId: r.id,
        after: { labels: t.codes.length, copies, tier: tier.tier },
        reason: input.reason,
      });
      return r;
    });
    return this.one(row);
  }

  async list(caller: Caller, q: { warehouseId?: string; status?: string; page: number; limit: number }) {
    if (q.warehouseId !== undefined) await this.deps.warehousesService.requireVisible(caller, q.warehouseId, 'inventory.view');
    const scope = caller.access.scope('inventory.view');
    const f = { ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }), ...(q.status === undefined ? {} : { status: q.status }) };
    const [rows, total] = await Promise.all([
      this.repo.listReprintRequests(scope, f, q.limit, (q.page - 1) * q.limit),
      this.repo.countReprintRequests(scope, f),
    ]);
    return {
      items: await this.views(rows),
      nextCursor: null,
      limit: q.limit,
      page: q.page,
      total: Math.min(total, 10_000),
      totalIsEstimate: total > 10_000,
    };
  }

  async get(caller: Caller, id: string) {
    const r = await this.repo.reprintRequest(id);
    if (r === null) throw new NotFoundError('Reprint request');
    await this.deps.warehousesService.requireVisible(caller, r.warehouseId, 'inventory.view');
    return this.one(r);
  }

  /** Approve (→ print job) or reject (note required by the route). One decision per request. */
  async decide(caller: Caller, id: string, approve: boolean, note: string | null) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lockReprintRequest(tx, id);
      if (r === null) throw new NotFoundError('Reprint request');
      if (r.status !== 'PENDING')
        throw new ConflictError(`This request is already ${r.status}`, { details: { reason: 'REQUEST_CLOSED' } });
      const permission = r.requiredPermission ?? 'labels.reprint_approve';
      if (!caller.access.isGlobal(permission))
        throw new ForbiddenError(`Approval needs ${permission}`, { details: { reason: 'TIER_PERMISSION', permission } });
      if (r.requestedBy === caller.userId && !isSuperAdmin(caller))
        throw new ForbiddenError('Another person must approve this (segregation of duties)', { details: { reason: 'SAME_PERSON' } });
      const job = approve
        ? await this.deps.labelsPrint.reprintJob(
            caller,
            r.warehouseId,
            r.codes,
            {
              reason: r.reason,
              copies: r.copies,
              ...(r.format === null ? {} : { format: r.format as 'PDF' | 'ZPL' }),
              ...(r.printerId === null ? {} : { printerId: r.printerId }),
            },
            tx,
          )
        : null;
      await this.repo.updateReprintRequest(tx, id, {
        status: approve ? 'APPROVED' : 'REJECTED',
        decidedBy: caller.userId,
        decidedAt: new Date(),
        decisionNote: note,
        printJobId: job?.id ?? null,
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: approve ? 'labels.reprint_approved' : 'labels.reprint_rejected',
        targetType: 'label_reprint_request',
        targetId: id,
        after: { printJobId: job?.id ?? null, requestedBy: r.requestedBy },
        ...(note === null ? {} : { reason: note }),
      });
    });
    const r = await this.repo.reprintRequest(id);
    if (r === null) throw new NotFoundError('Reprint request');
    return this.one(r);
  }

  private async one(r: ReprintRequestRow) {
    const [v] = await this.views([r]);
    if (v === undefined) throw new NotFoundError('Reprint request');
    return v;
  }

  private async views(rows: readonly ReprintRequestRow[]) {
    const names = await this.deps.authClient
      .contacts([...new Set(rows.flatMap((r) => (r.decidedBy === null ? [r.requestedBy] : [r.requestedBy, r.decidedBy])))])
      .catch(() => new Map<string, { fullName: string }>());
    const who = (userId: string) => ({ id: userId, name: names.get(userId)?.fullName ?? null });
    return rows.map((r) => ({
      id: r.id,
      warehouseId: r.warehouseId,
      codes: r.codes,
      labels: r.codes.length,
      copies: r.copies,
      reason: r.reason,
      format: r.format,
      printerId: r.printerId,
      status: r.status,
      approvalTier: r.approvalTier,
      requiredPermission: r.requiredPermission,
      requestedBy: who(r.requestedBy),
      requestedAt: r.createdAt,
      decidedBy: r.decidedBy === null ? null : who(r.decidedBy),
      decidedAt: r.decidedAt,
      decisionNote: r.decisionNote,
      printJobId: r.printJobId,
      version: r.version,
    }));
  }
}
