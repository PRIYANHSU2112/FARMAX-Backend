import { isSuperAdmin } from '@farmx/common/auth';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import { isUniqueViolation } from '@farmx/database';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, encodeCursor, toPageResult } from '../../middleware/paging.js';
import { SOR_ALERT_BEFORE, SOR_MAX_DAYS, SOR_RETURN_BEFORE } from '../stock/index.js';
import type { OwnershipRuleRow, TitleEventRow } from './consignment.repository.js';
import { deliveredShares } from './consignment.titles.js';

const conflict = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...details } });
const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const afterOf = (cursor: string | undefined) => {
  const c = decodeCursor(cursor);
  return c === null ? null : { at: new Date(String(c[0])), id: String(c[1]) };
};
const paise = (v: bigint | null) => (v === null ? null : Number(v) / 100);

export interface OwnershipRuleInput {
  vendorId: string;
  variantId: string;
  model: OwnershipRuleRow['model'];
  titleTrigger?: string;
  returnWindowDays?: number;
  note?: string | null;
}

const titleView = (t: TitleEventRow) => ({
  id: t.id,
  kind: t.kind,
  sourceType: t.sourceType,
  sourceId: t.sourceId,
  refNo: t.refNo,
  vendorId: t.vendorId,
  ownerType: t.ownerType,
  warehouseId: t.warehouseId,
  variantId: t.variantId,
  batchId: t.batchId,
  qty: t.qty,
  shipmentId: t.shipmentId,
  orderId: t.orderId,
  orderLineNo: t.orderLineNo,
  unitPrice: paise(t.unitPricePaise),
  listPrice: paise(t.listPricePaise),
  ruleId: t.ruleId,
  titleTrigger: t.titleTrigger,
  reversesId: t.reversesId,
  borneBy: t.borneBy,
  occurredAt: t.occurredAt,
  reviewedBy: t.reviewedBy,
  reviewedAt: t.reviewedAt,
  reviewRemarks: t.reviewRemarks,
});

/**
 * D-77 W19 consignment: ownership rule versions (W19.02: maker GLOBAL `vendors.manage` → checker
 * GLOBAL `vendors.approve`, approval activates and mirrors the model), title events (W19.03 reads +
 * attestation), SOR returns due (W19.06) and the W19.01 ownership attestation.
 */
export class ConsignmentService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'consignmentRepository'
      | 'stockRepository'
      | 'stockService'
      | 'stockVendors'
      | 'fulfilmentRepository'
      | 'auditService'
      | 'runInTransaction'
    >,
  ) {}

  private get repo() {
    return this.deps.consignmentRepository;
  }

  // ── W19.02 ownership rules ──

  async rules(f: { vendorId?: string; variantId?: string; status?: string }, p: Paging) {
    const rows = await this.repo.rules(
      { vendorId: f.vendorId, variantId: f.variantId, status: f.status?.split(',') },
      p.limit,
      afterOf(p.cursor),
    );
    return toPageResult(rows, p, (r) => [r.createdAt.toISOString(), r.id]);
  }

  async rule(id: string) {
    const r = await this.repo.rule(id);
    if (r === null) throw new NotFoundError('Ownership rule');
    return { ...r, history: await this.deps.auditService.forTargets([id], null, 50) };
  }

  async createRule(caller: Caller, input: OwnershipRuleInput) {
    this.requireMaker(caller);
    const [vendor, known] = await Promise.all([
      this.deps.stockRepository.vendor(input.vendorId),
      this.deps.stockService.ensureVariants([input.variantId]),
    ]);
    const issues = [
      ...(vendor === null ? [{ path: 'body.vendorId', message: 'unknown vendor' }] : []),
      ...(known.some((v) => v.variantId === input.variantId)
        ? []
        : [{ path: 'body.variantId', message: 'unknown SKU' }]),
    ];
    if (issues.length > 0) throw new ValidationError(issues);
    try {
      const id = await this.deps.runInTransaction(async (tx) => {
        const ruleNo = await this.deps.stockService.nextDocNo(tx, 'OWR');
        const r = await this.repo.createRule(tx, {
          ruleNo,
          vendorId: input.vendorId,
          variantId: input.variantId,
          model: input.model,
          titleTrigger: input.titleTrigger ?? 'FULFILMENT',
          returnWindowDays: input.returnWindowDays ?? SOR_MAX_DAYS,
          note: input.note ?? null,
          makerId: caller.userId,
        });
        await this.audit(tx, caller, 'ownership_rule.drafted', r.id, null, r);
        return r.id;
      });
      return await this.rule(id);
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict(
          'DRAFT_EXISTS',
          'This vendor and SKU already have a draft or pending rule; finish or reject it first',
        );
      throw err;
    }
  }

  async updateRule(
    caller: Caller,
    id: string,
    input: Partial<OwnershipRuleInput> & { expectedVersion: number },
  ) {
    this.requireMaker(caller);
    await this.step(
      caller,
      id,
      input.expectedVersion,
      ['DRAFT'],
      'ownership_rule.updated',
      null,
      async (tx) => {
        await this.repo.updateRule(tx, id, {
          ...(input.model === undefined ? {} : { model: input.model }),
          ...(input.titleTrigger === undefined ? {} : { titleTrigger: input.titleTrigger }),
          ...(input.returnWindowDays === undefined
            ? {}
            : { returnWindowDays: input.returnWindowDays }),
          ...(input.note === undefined ? {} : { note: input.note }),
        });
      },
    );
    return this.rule(id);
  }

  async submitRule(caller: Caller, id: string, expectedVersion: number) {
    this.requireMaker(caller);
    await this.step(
      caller,
      id,
      expectedVersion,
      ['DRAFT'],
      'ownership_rule.submitted',
      null,
      (tx) => this.repo.updateRule(tx, id, { status: 'PENDING_APPROVAL', submittedAt: new Date() }),
    );
    return this.rule(id);
  }

  /** Checker ≠ maker; the ACTIVE version is superseded and the model mirrored, all in one tx. */
  async approveRule(
    caller: Caller,
    id: string,
    input: { expectedVersion: number; note?: string | null },
  ) {
    this.requireChecker(caller);
    await this.step(
      caller,
      id,
      input.expectedVersion,
      ['PENDING_APPROVAL'],
      'ownership_rule.approved',
      null,
      async (tx, r) => {
        if (r.makerId === caller.userId && !isSuperAdmin(caller))
          throw new ForbiddenError(
            'Another person must approve the rule you drafted (segregation of duties)',
          );
        const now = new Date();
        const current = await this.repo.lockActiveRule(tx, r.vendorId, r.variantId);
        if (current !== null) {
          await this.repo.updateRule(tx, current.id, { status: 'SUPERSEDED', supersededAt: now });
          await this.audit(tx, caller, 'ownership_rule.superseded', current.id, current, {
            by: r.ruleNo,
          });
        }
        await this.repo.updateRule(tx, id, {
          status: 'ACTIVE',
          effectiveFrom: now,
          decidedBy: caller.userId,
          decidedAt: now,
          decisionNote: input.note ?? null,
        });
        await this.repo.mirrorModel(tx, r.vendorId, r.variantId, r.model);
        // D-79: the vendor may supply a new SKU now → product-service supply projection.
        await this.deps.stockVendors.emitSupply(tx, r.vendorId);
      },
    );
    return this.rule(id);
  }

  async rejectRule(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    this.requireChecker(caller);
    await this.step(
      caller,
      id,
      input.expectedVersion,
      ['DRAFT', 'PENDING_APPROVAL'],
      'ownership_rule.rejected',
      input.reason,
      (tx) =>
        this.repo.updateRule(tx, id, {
          status: 'REJECTED',
          decidedBy: caller.userId,
          decidedAt: new Date(),
          decisionNote: input.reason,
        }),
    );
    return this.rule(id);
  }

  // ── W19.03 title events ──

  async titleEvents(
    caller: Caller,
    f: {
      vendorId?: string;
      kind?: string;
      warehouseId?: string;
      from?: string;
      to?: string;
      reviewed?: boolean;
    },
    p: Paging,
  ) {
    if (f.warehouseId !== undefined) caller.access.require('inventory.view', f.warehouseId);
    const rows = await this.repo.titleEvents(
      caller.access.scope('inventory.view'),
      {
        vendorId: f.vendorId,
        kind: f.kind,
        warehouseId: f.warehouseId,
        reviewed: f.reviewed,
        from: f.from === undefined ? undefined : new Date(`${f.from}T00:00:00+05:30`),
        to:
          f.to === undefined
            ? undefined
            : new Date(new Date(`${f.to}T00:00:00+05:30`).getTime() + 86_400_000),
      },
      p.limit,
      afterOf(p.cursor),
    );
    const page = toPageResult(rows, p, (r) => [r.occurredAt.toISOString(), r.id]);
    return { ...page, items: page.items.map(titleView) };
  }

  /** Receipt → allocation → dispatch → delivery → fulfilment → title, for a shipment or a batch. */
  async timeline(caller: Caller, f: { shipmentId?: string; batchId?: string }) {
    const all = await this.repo.titlesOf(f);
    // A batch can sit in several warehouses: show only the events of warehouses the caller sees.
    const events =
      f.shipmentId !== undefined
        ? all
        : all.filter((e) => caller.access.can('inventory.view', e.warehouseId));
    const steps: { step: string; at: Date | null; ref: string | null; qty: number | null }[] = [];
    if (f.shipmentId !== undefined) {
      const s = await this.deps.fulfilmentRepository.shipment(f.shipmentId);
      if (s === null) throw new NotFoundError('Shipment');
      caller.access.require('inventory.view', s.warehouseId);
      for (const [step, at] of [
        ['RELEASED', s.releasedAt],
        ['ALLOCATED', s.allocatedAt],
        ['DISPATCHED', s.dispatchedAt],
        ['DELIVERED', s.deliveredAt],
        ['FULFILLED', s.fulfilledAt],
        ['CANCELLED', s.cancelledAt],
      ] as const)
        if (at !== null) steps.push({ step, at, ref: s.shipmentNo, qty: null });
    }
    for (const e of events)
      steps.push({ step: `TITLE_${e.kind}`, at: e.occurredAt, ref: e.refNo, qty: e.qty });
    steps.sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0));
    return {
      shipmentId: f.shipmentId ?? null,
      batchId: f.batchId ?? null,
      steps,
      events: events.map(titleView),
    };
  }

  /** vendor-service read (internal route): the raw event + SKU facts, money as integer paise strings. */
  async internalTitle(id: string) {
    const t = await this.repo.titleEvent(id);
    if (t === null) throw new NotFoundError('Title event');
    const [v, delivered, warehouseGstin] = await Promise.all([
      this.repo.variantFacts(t.variantId),
      this.deliveredOf(t),
      this.repo.warehouseGstin(t.warehouseId),
    ]);
    return {
      ...t,
      delivered,
      unitPricePaise: t.unitPricePaise?.toString() ?? null,
      listPricePaise: t.listPricePaise?.toString() ?? null,
      vendorDiscountPaise: t.vendorDiscountPaise.toString(),
      farmxDiscountPaise: t.farmxDiscountPaise.toString(),
      sku: v?.sku ?? null,
      productName: v?.name ?? null,
      gstRate: v?.gstRate ?? null,
      hsnCode: v?.hsnCode ?? null,
      warehouseGstin,
    };
  }

  /**
   * D-84: units of a title that passed before delivery and have reached the buyer since (null = none
   * yet). vendor-service pays only these.
   */
  private async deliveredOf(t: TitleEventRow): Promise<{ qty: number; at: Date } | null> {
    if (
      t.kind !== 'TRANSFER' ||
      t.shipmentId === null ||
      !['RESERVATION', 'DISPATCH'].includes(t.titleTrigger ?? '')
    )
      return null;
    const at = await this.repo.deliveredAt(t.shipmentId);
    if (at === null) return null;
    const qty =
      deliveredShares(await this.repo.titleAllocations(undefined, t.shipmentId)).get(t.sourceId) ??
      0;
    return { qty: Math.min(qty, t.qty), at };
  }

  /** vendor-service read: vendor name / GSTIN for statements. */
  async internalVendor(id: string) {
    const v = await this.repo.vendorFacts(id);
    if (v === null) throw new NotFoundError('Vendor');
    return v;
  }

  async reviewTitle(caller: Caller, id: string, remarks: string) {
    const t = await this.repo.titleEvent(id);
    if (t === null) throw new NotFoundError('Title event');
    caller.access.require('vendors.manage', t.warehouseId);
    if ((await this.repo.reviewTitle(id, caller.userId, remarks)) === 0)
      throw conflict('ALREADY_REVIEWED', 'This title event was already reviewed');
    return titleView((await this.repo.titleEvent(id)) ?? t);
  }

  // ── W19.01 attestation · W19.06 returns due ──

  async ownershipReview(caller: Caller, input: { warehouseId?: string; remarks: string }) {
    if (input.warehouseId === undefined) {
      if (!caller.access.isGlobal('vendors.manage'))
        throw new ForbiddenError('A network-wide review needs GLOBAL vendors.manage');
    } else caller.access.require('vendors.manage', input.warehouseId);
    return this.repo.addOwnershipReview({
      warehouseId: input.warehouseId ?? null,
      remarks: input.remarks,
      reviewedBy: caller.userId,
    });
  }

  /** D-79 P7 vendor portal / storage charges: SOR lots of every warehouse (the caller is checked by the route). */
  sorLots(
    f: { vendorId?: string; warehouseId?: string; dueWithinDays: number },
    limit: number,
    after: [string, string, string, string] | null,
  ) {
    return this.repo.sorDue('ALL', f, limit, after);
  }

  /** D-79 P8 day-180 lots for vendor-service: the lots with the return drafted by the daily job. */
  async sorLotsWithReturns(
    f: { vendorId?: string; warehouseId?: string; dueWithinDays: number },
    limit: number,
    after: [string, string, string, string] | null,
  ) {
    const rows = await this.repo.sorDue('ALL', f, limit, after);
    const flags = await this.repo.flags(rows.slice(0, limit));
    return rows.map((r) => ({
      ...r,
      rtvId:
        flags.find(
          (x) =>
            x.kind === 'RTV' &&
            x.warehouseId === r.warehouseId &&
            x.batchId === r.batchId &&
            x.vendorId === r.vendorId,
        )?.rtvId ?? null,
    }));
  }

  async sorDue(
    caller: Caller,
    f: { vendorId?: string; warehouseId?: string; dueWithin?: number },
    p: Paging,
  ) {
    if (f.warehouseId !== undefined) caller.access.require('inventory.view', f.warehouseId);
    const c = decodeCursor(p.cursor) as [string, string, string, string] | null;
    const rows = await this.repo.sorDue(
      caller.access.scope('inventory.view'),
      { ...f, dueWithinDays: f.dueWithin ?? SOR_ALERT_BEFORE },
      p.limit,
      c,
    );
    const page = rows.slice(0, p.limit);
    const flags = await this.repo.flags(page);
    const today = Date.parse(new Date(Date.now() + 19_800_000).toISOString().slice(0, 10));
    const last = page.at(-1);
    return {
      items: page.map((r) => {
        const mine = flags.filter(
          (x) =>
            x.warehouseId === r.warehouseId && x.batchId === r.batchId && x.vendorId === r.vendorId,
        );
        const daysLeft = Math.round((r.dueOn.getTime() - today) / 86_400_000);
        return {
          ...r,
          daysLeft,
          returnBy: new Date(r.dueOn.getTime() - SOR_RETURN_BEFORE * 86_400_000),
          state:
            daysLeft < 0 ? 'OVERDUE' : daysLeft <= SOR_RETURN_BEFORE ? 'RETURN_NOW' : 'DUE_SOON',
          alertedAt: mine.find((x) => x.kind === 'DUE')?.flaggedAt ?? null,
          rtvId: mine.find((x) => x.kind === 'RTV')?.rtvId ?? null,
        };
      }),
      nextCursor:
        rows.length > p.limit && last !== undefined
          ? encodeCursor([
              last.dueOn.toISOString().slice(0, 10),
              last.batchId,
              last.vendorId,
              last.warehouseId,
            ])
          : null,
      limit: p.limit,
    };
  }

  private requireMaker(caller: Caller) {
    if (!caller.access.isGlobal('vendors.manage'))
      throw new ForbiddenError('Ownership rules need the GLOBAL vendors.manage permission');
  }

  private requireChecker(caller: Caller) {
    if (!caller.access.isGlobal('vendors.approve'))
      throw new ForbiddenError(
        'Ownership rule decisions need the GLOBAL vendors.approve permission',
      );
  }

  private async step(
    caller: Caller,
    id: string,
    expectedVersion: number,
    from: readonly string[],
    action: string,
    reason: string | null,
    fn: (tx: Tx, r: OwnershipRuleRow) => Promise<unknown>,
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lockRule(tx, id);
      if (r === null) throw new NotFoundError('Ownership rule');
      if (r.version !== expectedVersion)
        throw conflict('VERSION_CONFLICT', 'The rule changed; reload it', {
          currentVersion: r.version,
        });
      if (!from.includes(r.status)) throw conflict('INVALID_STATE', `The rule is ${r.status}`);
      await fn(tx, r);
      await this.audit(tx, caller, action, id, { status: r.status }, null, reason);
    });
  }

  private audit(
    tx: Tx,
    caller: Caller,
    action: string,
    id: string,
    before: unknown,
    after: unknown,
    reason: string | null = null,
  ) {
    return this.deps.auditService.record(tx, actorOf(caller), {
      action,
      targetType: 'ownership_rule',
      targetId: id,
      before: before as object | null,
      after: after as object | null,
      reason,
    });
  }
}
