import { isSuperAdmin } from '@farmx/common/auth';
import { AppError, ErrorCode, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import { type RunInTransaction, type Tx, isUniqueViolation } from '@farmx/database';

import { emitQualityEvent } from '../../adapters/events.js';
import type { MediaClient } from '../../adapters/media-client.js';
import { nextNumber } from '../../adapters/numbers.js';
import type { WarehouseClient } from '../../adapters/warehouse-client.js';
import { type Caller, actorOf } from '../../middleware/guards.js';
import { conflict, versionConflict } from '../../middleware/http.js';
import { type Actor, type AuditService } from '../audit/index.js';
import type { ProjectionsService } from '../projections/index.js';
import type { ReleaseRepository } from './release.repository.js';
import type { ReleaseService } from './release.service.js';

type RecallRow = NonNullable<Awaited<ReturnType<ReleaseRepository['recall']>>>;
const LABEL: Record<string, string> = {
  PENDING_APPROVAL: 'Waiting for Super Admin approval (batch quarantined)',
  APPROVED: 'Recall active: buyers notified',
  REJECTED: 'Rejected (batch stays quarantined)',
  CLOSED: 'Closed',
};
/** CSV cell: quote, double quotes, neutralise formula injection. */
const cell = (v: string | number | Date | null): string => {
  if (v === null) return '';
  let s = v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

/**
 * D-77 W14.06 / W14.11 recall cases (REC-). Opening quarantines the batch everywhere at once
 * (BL-20: blocking never waits); Super Admin approval (≠ initiator) applies RECALL, which notifies
 * every buyer. Notices can be re-sent after 10 minutes; buyers acknowledge in the app.
 * Lock order: recall row, then batch state (versioned update).
 */
export class RecallsService {
  constructor(
    private readonly deps: {
      releaseRepository: ReleaseRepository;
      releaseService: ReleaseService;
      projectionsService: ProjectionsService;
      warehouseClient: WarehouseClient;
      mediaClient: MediaClient;
      auditService: AuditService;
      runInTransaction: RunInTransaction;
    },
  ) {}

  private get repo() {
    return this.deps.releaseRepository;
  }

  async open(caller: Caller, input: { batchId: string; reason: string; evidence?: string[] }) {
    if (!caller.access.isGlobal('quality.recall_initiate')) throw new ForbiddenError();
    if ((await this.deps.projectionsService.batch(input.batchId)) === null) throw new NotFoundError('Batch');
    const evidenceKeys = (input.evidence ?? []).map(
      (r, i) => this.deps.mediaClient.verify(r, caller.userId, `body.evidence[${String(i)}]`).key,
    );
    const actor = actorOf(caller);
    const id = await this.deps.runInTransaction(async (tx) => {
      const st = await this.repo.ensureState(tx, input.batchId);
      if (st.state === 'RECALLED') throw conflict('ALREADY_RECALLED', 'This batch is already recalled');
      if ((await this.repo.openRecall(tx, input.batchId)) !== null)
        throw conflict('RECALL_OPEN', 'A recall of this batch is already open');
      const recallNo = await nextNumber(tx, 'REC');
      const quarantineDecisionId =
        st.state === 'QUARANTINED'
          ? null
          : await this.deps.releaseService.decideInTx(
              tx,
              actor,
              {
                batchId: input.batchId,
                kind: 'QUARANTINE',
                remarks: `Recall ${recallNo}: ${input.reason}`.slice(0, 500),
                evidenceKeys,
                expectedVersion: st.version,
                idempotencyKey: `recall:${recallNo}:q`,
              },
              caller.requestId,
            );
      const r = await this.repo.createRecall(tx, {
        recallNo,
        batchId: input.batchId,
        reason: input.reason,
        evidenceKeys,
        quarantineDecisionId,
        initiatedBy: caller.userId,
      });
      await this.audit(tx, actor, 'recall.opened', r, input.reason);
      return r.id;
    }).catch((e: unknown) => {
      // Two openers at once: the partial unique (one open recall per batch) picks one.
      if (isUniqueViolation(e)) throw conflict('RECALL_OPEN', 'A recall of this batch is already open');
      throw e;
    });
    return this.get(id);
  }

  async approve(caller: Caller, id: string, input: { expectedVersion: number; note?: string }) {
    this.requireApprover(caller);
    const actor = actorOf(caller);
    await this.step(caller, id, input.expectedVersion, 'PENDING_APPROVAL', async (tx, r) => {
      const st = await this.repo.ensureState(tx, r.batchId);
      const recallDecisionId = await this.deps.releaseService.decideInTx(
        tx,
        actor,
        {
          batchId: r.batchId,
          kind: 'RECALL',
          remarks: `Recall ${r.recallNo}: ${r.reason}`.slice(0, 500),
          evidenceKeys: r.evidenceKeys,
          expectedVersion: st.version,
          idempotencyKey: `recall:${r.recallNo}:r`,
        },
        caller.requestId,
      );
      await this.repo.updateRecall(tx, id, {
        status: 'APPROVED',
        recallDecisionId,
        decidedBy: caller.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      });
      return 'recall.approved';
    }, input.note ?? null);
    return this.get(id);
  }

  async reject(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    this.requireApprover(caller);
    await this.step(caller, id, input.expectedVersion, 'PENDING_APPROVAL', async (tx) => {
      await this.repo.updateRecall(tx, id, {
        status: 'REJECTED',
        decidedBy: caller.userId,
        decidedAt: new Date(),
        decisionNote: input.reason,
      });
      return 'recall.rejected';
    }, input.reason);
    return this.get(id);
  }

  /** APPROVED → CLOSED; a note is required while some buyers have not acknowledged. */
  async close(caller: Caller, id: string, input: { expectedVersion: number; note?: string }) {
    if (!caller.access.isGlobal('quality.recall_initiate')) throw new ForbiddenError();
    await this.step(caller, id, input.expectedVersion, 'APPROVED', async (tx, r) => {
      const c = r.recallDecisionId === null ? undefined : (await this.repo.noticeCounts([r.recallDecisionId], tx)).get(r.recallDecisionId);
      if (c !== undefined && c.acked < c.total && input.note === undefined)
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Some buyers have not acknowledged: say why you close', 422, {
          details: { reason: 'NOTE_REQUIRED', acked: c.acked, total: c.total },
        });
      await this.repo.updateRecall(tx, id, { status: 'CLOSED', closedBy: caller.userId, closedAt: new Date(), closeNote: input.note ?? null });
      return 'recall.closed';
    }, input.note ?? null, false);
    return this.get(id);
  }

  /** In the COA approver's tx (independent COA failed): an approved, automatic case. */
  async attachAuto(tx: Tx, actor: Actor, batchId: string, recallDecisionId: string, reason: string) {
    const open = await this.repo.openRecall(tx, batchId);
    const now = new Date();
    if (open?.status === 'PENDING_APPROVAL') {
      await this.repo.lockRecall(tx, open.id);
      await this.repo.updateRecall(tx, open.id, {
        status: 'APPROVED',
        recallDecisionId,
        decidedBy: actor.userId,
        decidedAt: now,
        decisionNote: `Applied by the failed independent COA: ${reason}`.slice(0, 500),
      });
      return;
    }
    if (open !== null || actor.userId === null) return;
    const r = await this.repo.createRecall(tx, {
      recallNo: await nextNumber(tx, 'REC'),
      batchId,
      reason: reason.slice(0, 500),
      auto: true,
      status: 'APPROVED',
      recallDecisionId,
      initiatedBy: actor.userId,
      decidedBy: actor.userId,
      decidedAt: now,
    });
    await this.audit(tx, actor, 'recall.opened_auto', r, reason);
  }

  async list(q: { status?: string; batchId?: string; cursor?: string; limit: number }) {
    const rows = await this.repo.recalls(q);
    const page = rows.slice(0, q.limit);
    const [counts, batches] = await Promise.all([
      this.repo.noticeCounts(page.flatMap((r) => (r.recallDecisionId === null ? [] : [r.recallDecisionId]))),
      this.deps.projectionsService.batches([...new Set(page.map((r) => r.batchId))]),
    ]);
    return {
      items: page.map((r) => this.view(r, counts, batches.get(r.batchId)?.batchNo ?? null)),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async get(id: string) {
    const r = await this.mustRecall(id);
    const [counts, batch] = await Promise.all([
      this.repo.noticeCounts(r.recallDecisionId === null ? [] : [r.recallDecisionId]),
      this.deps.projectionsService.batch(r.batchId),
    ]);
    return { ...this.view(r, counts, batch?.batchNo ?? null), evidenceKeys: r.evidenceKeys, quarantineDecisionId: r.quarantineDecisionId };
  }

  /** In stock / in transit (warehouse-service, 3 s; NOT_AVAILABLE when down) and delivered (buyers). */
  async trace(id: string) {
    const r = await this.mustRecall(id);
    const [stock, buyers] = await Promise.all([this.deps.warehouseClient.batchStock(r.batchId), this.repo.batchBuyers(r.batchId)]);
    return {
      recallId: r.id,
      batchId: r.batchId,
      warehouses: stock?.warehouses ?? 'NOT_AVAILABLE',
      inTransit: stock?.inTransit ?? 'NOT_AVAILABLE',
      delivered: {
        units: buyers.reduce((s, b) => s + b.qty, 0),
        buyers: new Set(buyers.map((b) => b.customerUserId)).size,
        shipments: buyers.map((b) => ({
          shipmentId: b.shipmentId,
          orderId: b.orderId,
          orderNo: b.orderNo,
          warehouseId: b.warehouseId,
          qty: b.qty,
          dispatchedAt: b.dispatchedAt,
        })),
      },
    };
  }

  async notices(id: string) {
    const r = await this.mustRecall(id);
    const rows = r.recallDecisionId === null ? [] : await this.repo.notices(r.recallDecisionId);
    return {
      items: rows.map((n) => ({
        userId: n.userId,
        orderNo: n.orderNo,
        channel: n.channel,
        status: n.ackAt === null ? 'SENT' : 'ACKNOWLEDGED',
        sentAt: n.sentAt,
        lastSentAt: n.lastSentAt,
        resendCount: n.resendCount,
        ackAt: n.ackAt,
      })),
    };
  }

  /** Re-send unacknowledged notices last sent ≥ 10 minutes ago (one guarded UPDATE: no spam). */
  async resend(caller: Caller, id: string) {
    if (!caller.access.isGlobal('quality.recall_initiate')) throw new ForbiddenError();
    const r = await this.mustRecall(id);
    if (r.status !== 'APPROVED' || r.recallDecisionId === null)
      throw conflict('INVALID_STATE', `The recall is ${LABEL[r.status] ?? r.status}`);
    const decisionId = r.recallDecisionId;
    // Reads before the tx (no pool reads while holding row locks).
    const [batch, buyers] = await Promise.all([this.deps.projectionsService.batch(r.batchId), this.repo.batchBuyers(r.batchId)]);
    const v = batch === null ? undefined : (await this.deps.projectionsService.variants([batch.variantId])).get(batch.variantId);
    const orderOf = new Map(buyers.map((b) => [b.customerUserId, b]));
    const sent = await this.deps.runInTransaction(async (tx) => {
      const due = await this.repo.resendDue(tx, decisionId);
      if (due.length === 0) return 0;
      await emitQualityEvent(
        tx,
        'quality.batch_recalled.v1',
        {
          decisionId,
          batchId: r.batchId,
          batchNo: batch?.batchNo ?? r.recallNo,
          variantId: batch?.variantId ?? '',
          productName: v === undefined ? (batch?.batchNo ?? r.recallNo) : `${v.name} · ${v.variantName}`,
          cnNos: [],
          buyers: due.map((d) => ({
            userId: d.userId,
            orderId: orderOf.get(d.userId)?.orderId ?? '',
            orderNo: d.orderNo ?? orderOf.get(d.userId)?.orderNo ?? '',
          })),
          resend: Math.max(...due.map((d) => d.resendCount)),
        },
        caller.requestId,
      );
      await this.audit(tx, actorOf(caller), 'recall.notices_resent', r, null, { count: due.length });
      return due.length;
    });
    return { recallId: id, resent: sent, cooldownMinutes: 10 };
  }

  /** Customer app: "I have seen this recall" (own notice only; 404 otherwise). */
  async ack(customerUserId: string, decisionId: string) {
    if (!(await this.repo.ackNotice(decisionId, customerUserId))) throw new NotFoundError('Recall notice');
    return { decisionId, acknowledged: true };
  }

  async reportCsv(id: string): Promise<{ fileName: string; body: string }> {
    const r = await this.mustRecall(id);
    const rows = r.recallDecisionId === null ? [] : await this.repo.notices(r.recallDecisionId);
    const lines = [
      ['recallNo', 'batchId', 'userId', 'orderNo', 'channel', 'sentAt', 'lastSentAt', 'resendCount', 'ackAt'].join(','),
      ...rows.map((n) =>
        [r.recallNo, r.batchId, n.userId, n.orderNo, n.channel, n.sentAt, n.lastSentAt, n.resendCount, n.ackAt].map(cell).join(','),
      ),
    ];
    return { fileName: `${r.recallNo}-notices.csv`, body: `${lines.join('\n')}\n` };
  }

  // ── helpers ──

  private requireApprover(caller: Caller) {
    if (!caller.access.isGlobal('quality.recall_approve'))
      throw new ForbiddenError('Only a Super Admin decides a recall (quality.recall_approve)');
  }

  private async mustRecall(id: string): Promise<RecallRow> {
    const r = await this.repo.recall(id);
    if (r === null) throw new NotFoundError('Recall');
    return r;
  }

  private async step(
    caller: Caller,
    id: string,
    expectedVersion: number,
    from: string,
    run: (tx: Tx, r: RecallRow) => Promise<string>,
    reason: string | null,
    checker = true,
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lockRecall(tx, id);
      if (r === null) throw new NotFoundError('Recall');
      if (r.status !== from) throw conflict('INVALID_STATE', `The recall is ${LABEL[r.status] ?? r.status}`);
      if (r.version !== expectedVersion) throw versionConflict(r.version);
      if (checker && r.initiatedBy === caller.userId && !isSuperAdmin(caller))
        throw new ForbiddenError('The person who opened the recall cannot decide it', { details: { reason: 'SOD_VIOLATION' } });
      const action = await run(tx, r);
      await this.audit(tx, actorOf(caller), action, r, reason);
    });
  }

  private audit(tx: Tx, actor: Actor, action: string, r: { id: string; recallNo: string; batchId: string }, reason: string | null, extra: Record<string, unknown> = {}) {
    return this.deps.auditService.record(tx, actor, {
      action,
      targetType: 'recall',
      targetId: r.id,
      after: { recallNo: r.recallNo, batchId: r.batchId, ...extra },
      reason,
    });
  }

  private view(r: RecallRow, counts: Map<string, { total: number; acked: number }>, batchNo: string | null) {
    const c = r.recallDecisionId === null ? undefined : counts.get(r.recallDecisionId);
    return {
      id: r.id,
      recallNo: r.recallNo,
      batchId: r.batchId,
      batchNo,
      status: r.status,
      statusLabel: LABEL[r.status] ?? r.status,
      reason: r.reason,
      auto: r.auto,
      recallDecisionId: r.recallDecisionId,
      initiatedBy: r.initiatedBy,
      initiatedAt: r.initiatedAt,
      decidedBy: r.decidedBy,
      decidedAt: r.decidedAt,
      decisionNote: r.decisionNote,
      closedAt: r.closedAt,
      closeNote: r.closeNote,
      notices: { total: c?.total ?? 0, acknowledged: c?.acked ?? 0 },
      completenessPct: c === undefined || c.total === 0 ? null : Math.round((c.acked / c.total) * 100),
      version: r.version,
    };
  }
}
