import { isSuperAdmin } from '@farmx/common/auth';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@farmx/common/errors';
import { isUniqueViolation } from '@farmx/database';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, toPageResult } from '../../middleware/paging.js';
import { afterOf } from './compliance.eway.js';
import type { JsonInput, RuleRow } from './compliance.repository.js';

type CheckType = RuleRow['requiredChecks'][number];
const conflict = (reason: string, message: string) => new ConflictError(message, { details: { reason } });

export interface RuleInput {
  name: string;
  appliesWhen: Record<string, unknown>;
  requiredChecks: CheckType[];
  legalBasis?: string | null;
  periodLimitQty?: number | null;
  isActive?: boolean;
  effectiveFrom: string;
}

export type ReviewTarget = 'CASE' | 'EWAY_BILL' | 'TRANSFER_DOC' | 'VENDOR_RETURN';

/** Today in IST as a date (licence validity is a calendar date). */
export const istDay = () => new Date(new Date(Date.now() + 19_800_000).toISOString().slice(0, 10));

/** Effective dates are never in the past (a version cannot change orders already evaluated). */
const futureDate = (v: string, path = 'body.effectiveFrom') => {
  const d = new Date(v);
  if (d.getTime() < Date.now() - 60_000) throw new ValidationError([{ path, message: 'cannot be in the past' }]);
  return d;
};

const ruleView = (r: RuleRow, inForce: ReadonlySet<string>) => ({
  ...r,
  state: inForce.has(r.id)
    ? 'IN_FORCE'
    : r.status === 'APPROVED'
      ? r.effectiveFrom > new Date()
        ? 'SCHEDULED'
        : 'SUPERSEDED'
      : r.status,
});

/**
 * D-77 W20: licence / Rx rule versions (W20.06, maker → GLOBAL `compliance.rule_approve` checker,
 * effective-dated, never retroactive), the buyer licence register (W20.07), review marks and the
 * compliance queue of the dashboard (W20.01: open cases, e-way bills about to expire, transfer
 * documents and returns to vendor still waiting for their e-way bill number).
 */
export class ComplianceRegistry {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'complianceRepository' | 'transfersRepository' | 'quarantineRepository' | 'runInTransaction' | 'auditService' | 'config' | 'fulfilmentHandover'
    >,
  ) {}

  private get repo() {
    return this.deps.complianceRepository;
  }

  // ── rule versions ──

  /** Rules in force now (the registry the gate evaluates). */
  inForce() {
    return this.repo.rulesInForce(new Date());
  }

  async rules(f: { ruleKey?: string; status?: string }, p: Paging) {
    const [rows, now] = await Promise.all([
      this.repo.ruleVersions(f, p.limit, afterOf(decodeCursor(p.cursor))),
      this.repo.rulesInForce(new Date()),
    ]);
    const ids = new Set(now.map((r) => r.id));
    return toPageResult(
      rows.map((r) => ruleView(r, ids)),
      p,
      (r) => [r.createdAt.toISOString(), r.id],
    );
  }

  async rule(id: string) {
    const r = await this.repo.ruleVersion(id);
    if (r === null) throw new NotFoundError('Rule version');
    const now = await this.repo.rulesInForce(new Date());
    return ruleView(r, new Set(now.map((x) => x.id)));
  }

  /** New draft for a key (copy of the rule with the changes); one open draft per key. */
  async createRule(caller: Caller, input: RuleInput & { ruleKey: string }) {
    this.requireMaker(caller);
    const effectiveFrom = futureDate(input.effectiveFrom);
    try {
      const id = await this.deps.runInTransaction(async (tx) => {
        const r = await this.repo.createRuleVersion(tx, {
          ruleKey: input.ruleKey,
          versionNo: (await this.repo.lastVersionNo(tx, input.ruleKey)) + 1,
          name: input.name,
          appliesWhen: input.appliesWhen as JsonInput,
          requiredChecks: input.requiredChecks,
          legalBasis: input.legalBasis ?? null,
          periodLimitQty: input.periodLimitQty ?? null,
          isActive: input.isActive ?? true,
          effectiveFrom,
          makerId: caller.userId,
        });
        await this.audit(tx, caller, 'compliance.rule_drafted', r.id, { ruleKey: r.ruleKey, versionNo: r.versionNo });
        return r.id;
      });
      return await this.rule(id);
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('DRAFT_EXISTS', 'This rule already has an open draft; edit or decide that one');
      throw e;
    }
  }

  async updateRule(caller: Caller, id: string, input: Partial<RuleInput> & { expectedVersion: number }) {
    this.requireMaker(caller);
    const effectiveFrom = input.effectiveFrom === undefined ? undefined : futureDate(input.effectiveFrom);
    await this.step(caller, id, input.expectedVersion, ['DRAFT'], async (tx) => {
      await this.repo.updateRuleVersion(tx, id, {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.appliesWhen === undefined ? {} : { appliesWhen: input.appliesWhen as JsonInput }),
        ...(input.requiredChecks === undefined ? {} : { requiredChecks: input.requiredChecks }),
        ...(input.legalBasis === undefined ? {} : { legalBasis: input.legalBasis }),
        ...(input.periodLimitQty === undefined ? {} : { periodLimitQty: input.periodLimitQty }),
        ...(input.isActive === undefined ? {} : { isActive: input.isActive }),
        ...(effectiveFrom === undefined ? {} : { effectiveFrom }),
      });
      return { action: 'compliance.rule_edited', reason: null };
    });
    return this.rule(id);
  }

  async submitRule(caller: Caller, id: string, expectedVersion: number) {
    this.requireMaker(caller);
    await this.step(caller, id, expectedVersion, ['DRAFT'], async (tx) => {
      await this.repo.updateRuleVersion(tx, id, { status: 'PENDING_APPROVAL', submittedAt: new Date() });
      return { action: 'compliance.rule_submitted', reason: null };
    });
    return this.rule(id);
  }

  /** Checker ≠ maker; a date that passed while pending becomes now (never retroactive). */
  async approveRule(caller: Caller, id: string, input: { expectedVersion: number; note?: string | null }) {
    this.requireChecker(caller);
    await this.step(caller, id, input.expectedVersion, ['PENDING_APPROVAL'], async (tx, r) => {
      if (r.makerId === caller.userId && !isSuperAdmin(caller))
        throw new ForbiddenError('Another person must approve the rule you drafted (segregation of duties)');
      const now = new Date();
      await this.repo.updateRuleVersion(tx, id, {
        status: 'APPROVED',
        effectiveFrom: r.effectiveFrom < now ? now : r.effectiveFrom,
        decidedBy: caller.userId,
        decidedAt: now,
        decisionNote: input.note ?? null,
      });
      return { action: 'compliance.rule_approved', reason: input.note ?? null };
    });
    return this.rule(id);
  }

  async rejectRule(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    this.requireChecker(caller);
    await this.step(caller, id, input.expectedVersion, ['DRAFT', 'PENDING_APPROVAL'], async (tx) => {
      await this.repo.updateRuleVersion(tx, id, {
        status: 'REJECTED',
        decidedBy: caller.userId,
        decidedAt: new Date(),
        decisionNote: input.reason,
      });
      return { action: 'compliance.rule_rejected', reason: input.reason };
    });
    return this.rule(id);
  }

  // ── buyer licences ──

  async licences(caller: Caller, f: { customerUserId?: string; q?: string }, p: Paging) {
    this.requireMaker(caller);
    const today = istDay();
    const rows = await this.repo.licences(f, p.limit, afterOf(decodeCursor(p.cursor)));
    return toPageResult(
      rows.map((r) => ({ ...r, state: r.validUntil < today ? 'EXPIRED' : 'VALID' })),
      p,
      (r) => [r.verifiedAt.toISOString(), r.id],
    );
  }

  // ── D-78 N21 document register ──

  /** Invoices and LR copies (fulfilment), e-way bills (own) and challans (transfers), one newest-first list. */
  async documents(
    caller: Caller,
    f: { warehouseId?: string; docType?: string; status?: string; q?: string; from?: string; to?: string },
    p: Paging,
  ) {
    if (f.warehouseId !== undefined) caller.access.require('fulfilment.view', f.warehouseId);
    const scope = caller.access.scope('fulfilment.view');
    const after = afterOf(decodeCursor(p.cursor));
    const base = {
      ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
      ...(f.q === undefined ? {} : { q: f.q }),
      ...(f.status === undefined ? {} : { status: f.status }),
      ...(f.from === undefined ? {} : { from: new Date(`${f.from}T00:00:00+05:30`) }),
      ...(f.to === undefined ? {} : { to: new Date(new Date(`${f.to}T00:00:00+05:30`).getTime() + 86_400_000) }),
    };
    const want = (...k: string[]) => f.docType === undefined || k.includes(f.docType);
    const [own, bills, challans] = await Promise.all([
      want('INVOICE', 'LR_COPY')
        ? this.deps.fulfilmentHandover.registerDocs(scope, { ...base, ...(f.docType === undefined ? {} : { docType: f.docType }) }, p.limit, after)
        : Promise.resolve([]),
      want('EWAY_BILL') ? this.repo.ewayBills(scope, base, p.limit, after) : Promise.resolve([]),
      want('CHALLAN') ? this.deps.transfersRepository.docRegister(scope, base, p.limit, after) : Promise.resolve([]),
    ]);
    const rows = [
      ...own.map((d) => ({
        id: d.id,
        docType: d.docType,
        refNo: d.refNo,
        warehouseId: d.warehouseId,
        status: d.status,
        value: d.valuePaise === null ? null : Number(d.valuePaise) / 100,
        link: { kind: 'SHIPMENT', id: d.shipmentId },
        at: d.at,
      })),
      ...bills.map((b) => ({
        id: b.id,
        docType: 'EWAY_BILL',
        refNo: b.ewbNo,
        warehouseId: b.warehouseId,
        status: b.status,
        value: b.valuePaise === null ? null : Number(b.valuePaise) / 100,
        link: { kind: 'EWAY_BILL', id: b.id },
        at: b.createdAt,
      })),
      ...challans.map((c) => ({
        id: c.id,
        docType: 'CHALLAN',
        refNo: c.refNo,
        warehouseId: c.warehouseId,
        status: c.status,
        value: Number(c.valuePaise) / 100,
        link: { kind: 'TRANSFER', id: c.transferId },
        at: c.at,
      })),
    ].sort((a, b) => b.at.getTime() - a.at.getTime() || b.id.localeCompare(a.id));
    return toPageResult(rows.slice(0, p.limit + 1), p, (r) => [r.at.toISOString(), r.id]);
  }

  // ── dashboard queue + review marks ──

  async queue(caller: Caller, f: { warehouseId?: string; type?: string; q?: string }, p: Paging) {
    if (f.warehouseId !== undefined) caller.access.require('fulfilment.view', f.warehouseId);
    const scope = caller.access.scope('fulfilment.view');
    const after = afterOf(decodeCursor(p.cursor));
    const want = (k: string) => f.type === undefined || f.type === k;
    const none = Promise.resolve([] as never[]);
    const [cases, bills, docs, rtvs] = await Promise.all([
      want('ORD') ? this.repo.queueCases(scope, f, p.limit, after) : none,
      want('EWB') ? this.repo.ewayBills(scope, { ...f, status: 'EXPIRING' }, p.limit, after) : none,
      want('TRF') ? this.deps.transfersRepository.docsAwaitingEway(scope, f.warehouseId, f.q, p.limit, after) : none,
      want('RTV')
        ? this.deps.quarantineRepository.rtvAwaitingEway(
            scope,
            { ...f, thresholdPaise: this.deps.config.EWAY_BILL_THRESHOLD_PAISE },
            p.limit,
            after,
          )
        : none,
    ]);
    const rows = [
      ...cases.map((c) => ({
        type: 'ORD',
        reviewTarget: 'CASE',
        id: c.id,
        refNo: c.caseNo,
        warehouseId: c.warehouseId,
        status: c.status,
        dueAt: c.slaDueAt,
        value: null as number | null,
        link: { kind: 'COMPLIANCE_CASE', id: c.id },
        at: c.createdAt,
      })),
      ...bills.map((b) => ({
        type: 'EWB',
        reviewTarget: 'EWAY_BILL',
        id: b.id,
        refNo: b.ewbNo,
        warehouseId: b.warehouseId,
        status: 'EXPIRING',
        dueAt: b.validUntil,
        value: b.valuePaise === null ? null : Number(b.valuePaise) / 100,
        link: { kind: 'EWAY_BILL', id: b.id },
        at: b.createdAt,
      })),
      ...docs.map((d) => ({
        type: 'TRF',
        reviewTarget: 'TRANSFER_DOC',
        id: d.id,
        refNo: d.docNo,
        warehouseId: d.warehouseId,
        status: 'EWAY_MISSING',
        dueAt: null as Date | null,
        value: Number(d.valuePaise) / 100,
        link: { kind: 'TRANSFER', id: d.transferId },
        at: d.at,
      })),
      ...rtvs.map((r) => ({
        type: 'RTV',
        reviewTarget: 'VENDOR_RETURN',
        id: r.id,
        refNo: r.rtvNo,
        warehouseId: r.warehouseId,
        status: 'EWAY_REQUIRED',
        dueAt: null as Date | null,
        value: Number(r.valuePaise) / 100,
        link: { kind: 'VENDOR_RETURN', id: r.id },
        at: r.createdAt,
      })),
    ]
      .sort((a, b) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : -1))
      .slice(0, p.limit + 1);
    const reviews = await this.repo.lastReviews(rows.map((r) => r.id));
    return toPageResult(
      rows.map((r) => ({ ...r, lastReview: reviews.get(r.id) ?? null })),
      p,
      (r) => [r.at.toISOString(), r.id],
    );
  }

  /** "Reviewed" mark on a queue item (append-only); GLOBAL compliance.review. */
  async review(caller: Caller, input: { targetType: ReviewTarget; targetId: string; remarks: string }) {
    this.requireMaker(caller);
    const warehouseId = await this.targetWarehouse(input.targetType, input.targetId);
    await this.deps.runInTransaction((tx) =>
      this.repo.addReview(tx, { ...input, warehouseId, reviewedBy: caller.userId }),
    );
    return { targetType: input.targetType, targetId: input.targetId, reviewedAt: new Date() };
  }

  /** KPI: e-way bills expiring within 24 h + documents still waiting for their number. */
  // shortcut: TRF / RTV counts read at most 101 rows each, a COUNT query when either queue grows past 100.
  async ewayToReview(scope: WarehouseScope, warehouseId?: string) {
    const page = { limit: 100 };
    const [expiring, docs, rtvs] = await Promise.all([
      this.repo.ewayExpiringCount(scope, warehouseId),
      this.deps.transfersRepository.docsAwaitingEway(scope, warehouseId, undefined, page.limit, null),
      this.deps.quarantineRepository.rtvAwaitingEway(
        scope,
        { ...(warehouseId === undefined ? {} : { warehouseId }), thresholdPaise: this.deps.config.EWAY_BILL_THRESHOLD_PAISE },
        page.limit,
        null,
      ),
    ]);
    return expiring + docs.length + rtvs.length;
  }

  private async targetWarehouse(type: ReviewTarget, id: string): Promise<string | null> {
    const missing = () => new NotFoundError('Queue item');
    if (type === 'CASE') {
      const c = await this.repo.case(id);
      if (c === null) throw missing();
      return c.warehouseId;
    }
    if (type === 'EWAY_BILL') {
      const b = await this.repo.eway(id);
      if (b === null) throw missing();
      return b.warehouseId;
    }
    if (type === 'TRANSFER_DOC') {
      const w = await this.deps.transfersRepository.docWarehouse(id);
      if (w === null) throw missing();
      return w;
    }
    const r = await this.deps.quarantineRepository.vendorReturn(id);
    if (r === null) throw missing();
    return r.warehouseId;
  }

  private requireMaker(caller: Caller) {
    if (!caller.access.isGlobal('compliance.review'))
      throw new ForbiddenError('This needs the GLOBAL compliance review permission');
  }

  private requireChecker(caller: Caller) {
    if (!caller.access.isGlobal('compliance.rule_approve'))
      throw new ForbiddenError('Rule decisions need the GLOBAL compliance.rule_approve permission');
  }

  private async step(
    caller: Caller,
    id: string,
    expectedVersion: number,
    from: readonly string[],
    fn: (tx: Tx, r: RuleRow) => Promise<{ action: string; reason: string | null }>,
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lockRuleVersion(tx, id);
      if (r === null) throw new NotFoundError('Rule version');
      if (r.version !== expectedVersion) throw conflict('VERSION_CONFLICT', 'The rule version changed; reload it');
      if (!from.includes(r.status)) throw conflict('INVALID_STATE', `The rule version is ${r.status}`);
      const a = await fn(tx, r);
      await this.audit(tx, caller, a.action, r.id, { ruleKey: r.ruleKey, versionNo: r.versionNo }, a.reason);
    });
  }

  private audit(tx: Tx, caller: Caller, action: string, id: string, after: Record<string, unknown>, reason: string | null = null) {
    return this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      { action, targetType: 'compliance_rule', targetId: id, after, reason },
    );
  }
}
