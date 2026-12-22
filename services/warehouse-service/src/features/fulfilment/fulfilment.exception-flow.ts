import { isSuperAdmin } from '@farmx/common/auth';
import {
  AppError,
  ConflictError,
  ErrorCode,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import { type Caller, WAREHOUSE_PERMISSIONS } from '../../middleware/guards.js';
import { csvCell } from '../../middleware/paging.js';
import { TYPE_LABEL } from './fulfilment.exceptions.js';
import type { ExceptionRow } from './fulfilment.repository.js';
import { istStart, pct } from './fulfilment.rules.js';

type ExType = ExceptionRow['type'];
type Severity = ExceptionRow['severity'];

const OPEN: readonly ExceptionRow['status'][] = ['OPEN', 'IN_REVIEW', 'PENDING_APPROVAL'];
const SEVERITIES: readonly Severity[] = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const MAX_LEVEL = 3;
const SWEEP_BATCH = 200;
const MAX_RANGE_DAYS = 92;
const HISTORY_LIMIT = 100;
/** Whoever approves when no rule names an escalation audience. */
const DEFAULT_ESCALATION = 'inventory.exception_approve';

/**
 * D-77 W15 case workflow on the one exception register (W3.11 / W9.04 / W15):
 * OPEN → IN_REVIEW (assigned) → PENDING_APPROVAL (investigation) → RESOLVED (approved, ≠ raiser /
 * investigator) → CLOSED; PENDING_APPROVAL → IN_REVIEW (sent back); OPEN / IN_REVIEW → CANCELLED.
 * Approval never moves stock (adjustments stay Super Admin, BL-16). Every step locks the row,
 * checks `expectedVersion` and writes the audit row in the same transaction (= W15.06 history).
 */
export class FulfilmentExceptionFlow {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'fulfilmentRepository'
      | 'fulfilmentReadRepository'
      | 'fulfilmentExceptions'
      | 'fulfilmentSettings'
      | 'runInTransaction'
      | 'auditService'
      | 'authClient'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.fulfilmentRepository;
  }

  async assign(
    caller: Caller,
    id: string,
    input: { userId: string; note?: string | null; expectedVersion: number },
  ) {
    const pre = await this.visible(caller, id, 'fulfilment.manage');
    if (
      !(await this.deps.authClient.scopeMembers(pre.warehouseId)).some(
        (m) => m.userId === input.userId,
      )
    )
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        'The assignee is not on this warehouse team',
        422,
        {
          details: { reason: 'NOT_A_MEMBER' },
        },
      );
    await this.step(
      caller,
      id,
      input.expectedVersion,
      'fulfilment.manage',
      ['OPEN', 'IN_REVIEW'],
      async (tx, e) => {
        await this.repo.updateException(tx, id, { status: 'IN_REVIEW', assignedTo: input.userId });
        await this.audit(
          tx,
          caller,
          'exception.assigned',
          id,
          { assignedTo: input.userId },
          input.note ?? null,
        );
        if (input.userId !== caller.userId)
          await emitWarehouseEvent(
            tx,
            'warehouse.user_notice.v1',
            {
              userId: input.userId,
              warehouseId: e.warehouseId,
              kind: 'TASK_ASSIGNED',
              refNo: e.exNo,
              title: `Exception ${e.exNo} assigned to you`,
              body: e.title,
              deepLink: `/exceptions/${id}`,
            },
            caller.requestId,
          );
      },
    );
    return this.deps.fulfilmentExceptions.get(caller, id);
  }

  /** W15.04: findings in → PENDING_APPROVAL. Impact figures are recorded, never posted. */
  async investigate(
    caller: Caller,
    id: string,
    input: {
      rootCauseCode: string;
      correctiveAction: string;
      inventoryImpactQty?: number | null;
      costImpactPaise?: number | null;
      evidenceKeys?: string[];
      expectedVersion: number;
    },
  ) {
    await this.step(
      caller,
      id,
      input.expectedVersion,
      'fulfilment.manage',
      ['OPEN', 'IN_REVIEW'],
      async (tx, e) => {
        const evidence = [...new Set([...e.evidenceKeys, ...(input.evidenceKeys ?? [])])];
        if (evidence.length > 12)
          throw new ValidationError([
            { path: 'body.evidenceKeys', message: 'at most 12 evidence files per exception' },
          ]);
        await this.repo.updateException(tx, id, {
          status: 'PENDING_APPROVAL',
          rootCauseCode: input.rootCauseCode,
          correctiveAction: input.correctiveAction,
          inventoryImpactQty: input.inventoryImpactQty ?? null,
          costImpactPaise:
            input.costImpactPaise === undefined || input.costImpactPaise === null
              ? null
              : BigInt(input.costImpactPaise),
          evidenceKeys: evidence,
          investigatedBy: caller.userId,
          investigatedAt: new Date(),
          assignedTo: e.assignedTo ?? caller.userId,
        });
        await this.audit(tx, caller, 'exception.investigated', id, {
          rootCauseCode: input.rootCauseCode,
          inventoryImpactQty: input.inventoryImpactQty ?? null,
          costImpactPaise: input.costImpactPaise ?? null,
        });
      },
    );
    return this.deps.fulfilmentExceptions.get(caller, id);
  }

  /** W15.05 approve → RESOLVED. The approver is neither the raiser nor the investigator. */
  async approve(
    caller: Caller,
    id: string,
    input: { note?: string | null; expectedVersion: number },
  ) {
    await this.step(
      caller,
      id,
      input.expectedVersion,
      'inventory.exception_approve',
      ['PENDING_APPROVAL'],
      async (tx, e) => {
        if (!isSuperAdmin(caller) && (caller.userId === e.reportedBy || caller.userId === e.investigatedBy))
          throw new ForbiddenError(
            'Someone else approves an exception you raised or investigated',
            {
              details: { reason: 'SOD_VIOLATION' },
            },
          );
        const now = new Date();
        await this.repo.updateException(tx, id, {
          status: 'RESOLVED',
          approvedBy: caller.userId,
          approvedAt: now,
          resolvedBy: caller.userId,
          resolvedAt: now,
          resolution: {
            action: 'APPROVED',
            rootCauseCode: e.rootCauseCode,
            note: input.note ?? null,
          },
        });
        await this.audit(
          tx,
          caller,
          'exception.approved',
          id,
          { rootCauseCode: e.rootCauseCode },
          input.note ?? null,
        );
        await this.deps.fulfilmentExceptions.afterResolved(tx, e);
      },
    );
    return this.deps.fulfilmentExceptions.get(caller, id);
  }

  /** W15.05 "Return for rework" → IN_REVIEW with the reason. */
  async sendBack(caller: Caller, id: string, input: { reason: string; expectedVersion: number }) {
    await this.step(
      caller,
      id,
      input.expectedVersion,
      'inventory.exception_approve',
      ['PENDING_APPROVAL'],
      async (tx) => {
        await this.repo.updateException(tx, id, { status: 'IN_REVIEW' });
        await this.audit(
          tx,
          caller,
          'exception.returned',
          id,
          { status: 'IN_REVIEW' },
          input.reason,
        );
      },
    );
    return this.deps.fulfilmentExceptions.get(caller, id);
  }

  /** Raised in error → CANCELLED (terminal). A case awaiting approval is sent back first. */
  async cancel(caller: Caller, id: string, input: { reason: string; expectedVersion: number }) {
    await this.step(
      caller,
      id,
      input.expectedVersion,
      'fulfilment.manage',
      ['OPEN', 'IN_REVIEW'],
      async (tx) => {
        await this.repo.updateException(tx, id, {
          status: 'CANCELLED',
          resolution: { action: 'CANCELLED', note: input.reason },
        });
        await this.audit(
          tx,
          caller,
          'exception.cancelled',
          id,
          { status: 'CANCELLED' },
          input.reason,
        );
      },
    );
    return this.deps.fulfilmentExceptions.get(caller, id);
  }

  /** Manual escalation: one level up (max 3) and a push to the rule's escalation audience. */
  async escalate(caller: Caller, id: string, input: { reason: string; expectedVersion: number }) {
    await this.step(caller, id, input.expectedVersion, 'fulfilment.manage', OPEN, async (tx, e) => {
      if (e.escalationLevel >= MAX_LEVEL)
        throw new ConflictError('Already at the top escalation level', {
          details: { reason: 'MAX_LEVEL' },
        });
      await this.raiseLevel(tx, e, e.escalationLevel + 1, false, caller);
      await this.audit(
        tx,
        caller,
        'exception.escalated',
        id,
        { level: e.escalationLevel + 1 },
        input.reason,
      );
    });
    return this.deps.fulfilmentExceptions.get(caller, id);
  }

  /**
   * SLA breach → level 1 (rides the 5-min alerts sweep: ≤ 5 min late, no per-case jobs). Each case
   * is locked and re-checked, so two sweeps (or a manual escalation) never escalate it twice.
   */
  async sweepEscalations() {
    const due = await this.repo.overdueUnescalated(new Date(), SWEEP_BATCH);
    let escalated = 0;
    for (const { id } of due)
      try {
        escalated += await this.deps.runInTransaction(async (tx) => {
          const e = await this.repo.lockException(tx, id);
          if (e === null || !OPEN.includes(e.status) || e.escalationLevel > 0) return 0;
          if (e.slaDueAt === null || e.slaDueAt.getTime() > Date.now()) return 0;
          await this.raiseLevel(tx, e, 1, true, null);
          await this.deps.auditService.record(
            tx,
            { userId: null, ip: null, requestId: `ex-sla-${id}` },
            {
              action: 'exception.escalated',
              targetType: 'exception',
              targetId: id,
              after: { level: 1, auto: true },
              reason: 'SLA passed',
            },
          );
          return 1;
        });
      } catch (err) {
        this.deps.logger.warn(
          { err, exceptionId: id },
          'exception escalation failed; next sweep retries',
        );
      }
    return { checked: due.length, escalated };
  }

  /** W15.06: the case audit trail, newest first (keyset on the audit id). */
  async history(caller: Caller, id: string, before: string | null, limit: number) {
    await this.visible(caller, id, 'fulfilment.view');
    const n = Math.min(limit, HISTORY_LIMIT);
    const rows = await this.deps.auditService.forTargets([id], before, n);
    const more = rows.length > n;
    const items = rows.slice(0, n);
    return {
      items: items.map((r) => ({
        id: r.id,
        action: r.action,
        actorUserId: r.actorUserId,
        after: r.after,
        reason: r.reason,
        at: r.createdAt,
      })),
      nextCursor: more ? (items.at(-1)?.id ?? null) : null,
    };
  }

  // ── W15.07 rules ──

  /**
   * Every type × severity: the saved rule, or the fallback (24×7 hours setting) without `version`,
   * so saving it creates the rule.
   */
  async rules(caller: Caller) {
    if (!caller.access.holdsAnywhere('fulfilment.view')) throw new ForbiddenError();
    const [saved, hours] = await Promise.all([
      this.repo.exceptionRules(),
      this.deps.fulfilmentSettings.get('fulfilment.exceptionSlaHours'),
    ]);
    const byKey = new Map(saved.map((r) => [`${r.type}:${r.severity}`, r]));
    const items = (Object.keys(TYPE_LABEL) as ExType[]).flatMap((type) =>
      SEVERITIES.map((severity) => {
        const id = `${type}:${severity}`;
        const r = byKey.get(id);
        return r === undefined
          ? {
              id,
              type,
              typeLabel: TYPE_LABEL[type],
              severity,
              ownerPermission: 'fulfilment.manage',
              slaMinutes: hours[severity] * 60,
              escalationPermission: DEFAULT_ESCALATION,
              active: false,
              configured: false,
            }
          : { id, ...r, typeLabel: TYPE_LABEL[type], configured: true };
      }),
    );
    return { items };
  }

  async putRule(
    caller: Caller,
    type: ExType,
    severity: Severity,
    input: {
      ownerPermission: string;
      slaMinutes: number;
      escalationPermission: string;
      active: boolean;
      expectedVersion?: number;
    },
  ) {
    if (!caller.access.isGlobal('warehouse.configure'))
      throw new ForbiddenError('Exception SLA rules are set centrally');
    for (const k of ['ownerPermission', 'escalationPermission'] as const)
      if (!WAREHOUSE_PERMISSIONS.has(input[k]))
        throw new ValidationError([
          { path: `body.${k}`, message: 'is not a warehouse permission' },
        ]);
    // Open cases keep their due time: a rule only applies to cases raised after it is saved.
    return this.deps.runInTransaction(async (tx) => {
      const n = await this.repo.putExceptionRule(
        tx,
        type,
        severity,
        {
          ownerPermission: input.ownerPermission,
          slaMinutes: input.slaMinutes,
          escalationPermission: input.escalationPermission,
          active: input.active,
          updatedBy: caller.userId,
        },
        input.expectedVersion,
      );
      if (n === 0)
        throw new ConflictError('The rule changed; reload it', {
          details: { reason: 'VERSION_CONFLICT' },
        });
      await this.deps.auditService.record(
        tx,
        { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
        {
          action: 'exception_rule.saved',
          targetType: 'exception_rule',
          targetId: `${type}:${severity}`,
          after: { ...input },
          reason: null,
        },
      );
      return this.repo.exceptionRule(type, severity, tx);
    });
  }

  // ── W15.08 analysis ──

  async analysis(caller: Caller, f: { from: string; to: string; warehouseId?: string }) {
    const rows = await this.analysisRows(caller, f);
    const sum = (
      k: 'raised' | 'open' | 'resolved' | 'resolvedOnTime' | 'cancelled' | 'impactQty',
    ) => rows.reduce((a, r) => a + r[k], 0);
    const group = (
      key: (r: (typeof rows)[number]) => string | null,
      label: (r: (typeof rows)[number]) => string | null,
    ) => {
      const m = new Map<
        string,
        { key: string | null; label: string | null; raised: number; costImpactPaise: bigint }
      >();
      for (const r of rows) {
        const k = key(r) ?? '';
        const g = m.get(k) ?? { key: key(r), label: label(r), raised: 0, costImpactPaise: 0n };
        g.raised += r.raised;
        g.costImpactPaise += r.costImpactPaise;
        m.set(k, g);
      }
      return [...m.values()]
        .sort((a, b) => b.raised - a.raised)
        .map((g) => ({ ...g, costImpactPaise: Number(g.costImpactPaise) }));
    };
    return {
      from: f.from,
      to: f.to,
      totals: {
        raised: sum('raised'),
        open: sum('open'),
        resolved: sum('resolved'),
        cancelled: sum('cancelled'),
        resolvedWithinSlaPct: pct(sum('resolvedOnTime'), sum('resolved')),
        impactQty: sum('impactQty'),
        costImpactPaise: Number(rows.reduce((a, r) => a + r.costImpactPaise, 0n)),
      },
      byType: group(
        (r) => r.type,
        (r) => r.type,
      ),
      byRootCause: group(
        (r) => r.rootCauseCode,
        (r) => r.rootCauseCode ?? 'Not investigated',
      ),
      byVendor: group(
        (r) => r.vendorId,
        (r) => r.vendorName ?? (r.vendorId === null ? 'No vendor' : null),
      ),
    };
  }

  async *analysisCsv(caller: Caller, f: { from: string; to: string; warehouseId?: string }) {
    const rows = await this.analysisRows(caller, f);
    yield 'Type,Root cause,Vendor,Raised,Open,Resolved,Resolved within SLA,Cancelled,Impact qty,Cost impact (INR),Avg minutes to resolve\n';
    for (const r of rows)
      yield `${[
        r.type,
        r.rootCauseCode ?? '',
        r.vendorName ?? '',
        r.raised,
        r.open,
        r.resolved,
        r.resolvedOnTime,
        r.cancelled,
        r.impactQty,
        (Number(r.costImpactPaise) / 100).toFixed(2),
        r.avgResolveMinutes === null ? '' : Math.round(r.avgResolveMinutes),
      ]
        .map((v) => csvCell(v))
        .join(',')}\n`;
  }

  // ── helpers ──

  private async analysisRows(
    caller: Caller,
    f: { from: string; to: string; warehouseId?: string },
  ) {
    if (f.warehouseId !== undefined) caller.access.require('fulfilment.view', f.warehouseId);
    const from = istStart(f.from);
    const to = new Date(istStart(f.to).getTime() + 86_400_000);
    if (to <= from || to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86_400_000)
      throw new ValidationError([
        { path: 'query.to', message: `range is 1–${String(MAX_RANGE_DAYS)} days` },
      ]);
    return this.deps.fulfilmentReadRepository.exceptionAnalysis(
      caller.access.scope('fulfilment.view'),
      f.warehouseId,
      from,
      to,
    );
  }

  private async raiseLevel(
    tx: Tx,
    e: ExceptionRow,
    level: number,
    auto: boolean,
    caller: Caller | null,
  ) {
    const rule = await this.repo.exceptionRule(e.type, e.severity, tx);
    const now = new Date();
    await this.repo.updateException(tx, e.id, { escalationLevel: level, escalatedAt: now });
    await emitWarehouseEvent(
      tx,
      'warehouse.exception_escalated.v1',
      {
        exceptionId: e.id,
        exNo: e.exNo,
        warehouseId: e.warehouseId,
        type: e.type,
        severity: e.severity,
        level,
        permission: rule?.escalationPermission ?? DEFAULT_ESCALATION,
        title: e.title,
        auto,
        escalatedAt: now.toISOString(),
      },
      caller?.requestId ?? `ex-sla-${e.id}`,
    );
  }

  /** 404 when the case is not visible, 403 without `key` at its warehouse. */
  private async visible(caller: Caller, id: string, key: string) {
    const e = await this.repo.exception(id);
    if (e === null || !caller.access.can('fulfilment.view', e.warehouseId))
      throw new NotFoundError('Exception');
    caller.access.require(key, e.warehouseId);
    return e;
  }

  private async step(
    caller: Caller,
    id: string,
    expectedVersion: number,
    key: string,
    from: readonly ExceptionRow['status'][],
    fn: (tx: Tx, e: ExceptionRow) => Promise<void>,
  ) {
    await this.visible(caller, id, key);
    await this.deps.runInTransaction(async (tx) => {
      const e = await this.repo.lockException(tx, id);
      if (e === null) throw new NotFoundError('Exception');
      if (e.version !== expectedVersion)
        throw new ConflictError('The exception changed; reload it', {
          details: { reason: 'VERSION_CONFLICT', version: e.version },
        });
      if (!from.includes(e.status))
        throw new ConflictError(`Not allowed while the exception is ${e.status}`, {
          details: { reason: 'INVALID_STATE', status: e.status },
        });
      await fn(tx, e);
    });
  }

  private audit(
    tx: Tx,
    caller: Caller,
    action: string,
    id: string,
    after: Record<string, unknown>,
    reason: string | null = null,
  ) {
    return this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      { action, targetType: 'exception', targetId: id, after, reason },
    );
  }
}
