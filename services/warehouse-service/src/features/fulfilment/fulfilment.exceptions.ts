import { ConflictError, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import {
  type Paging,
  csvCell,
  decodeCursor,
  offsetOf,
  toPageResult,
} from '../../middleware/paging.js';
import type { CountedLot } from './fulfilment.delivery.js';
import type { ExceptionRow, JsonInput } from './fulfilment.repository.js';
import { exceptionDue, istDay, istStart, pct } from './fulfilment.rules.js';

type Severity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
type ExType = ExceptionRow['type'];
type Cause = NonNullable<ExceptionRow['cause']>;

export interface RaiseInput {
  type: ExType;
  cause?: Cause | null;
  severity?: Severity;
  warehouseId: string;
  orderId?: string | null;
  shipmentId?: string | null;
  variantId?: string | null;
  batchId?: string | null;
  requiredQty?: number;
  availableQty?: number;
  impactedQty?: number;
  reportedLocation?: string | null;
  /** D-74: bin exceptions (BIN_*) block the bin for allocation while open. */
  binId?: string | null;
  expectedRef?: string | null;
  /** D-75 06.16: what was scanned instead of `expectedRef`, and evidence photos (media keys). */
  scannedRef?: string | null;
  evidenceKeys?: readonly string[];
  title: string;
  diagnostic?: Record<string, unknown>;
  proposal?: Record<string, unknown>;
  dedupeKey?: string | null;
  reportedBy?: string | null;
  /** D-77: vendor at fault (W15 / W19 analysis) and links to the documents involved. */
  vendorId?: string | null;
  links?: readonly { refType: string; refId: string; label?: string | null }[];
}

export const TYPE_LABEL: Record<ExType, string> = {
  SHORTAGE: 'Shortage',
  PARTIAL: 'Partial',
  CANCELLATION: 'Cancellation',
  ALLOCATION_ISSUE: 'Allocation issue',
  QUALITY: 'Quality',
  DELIVERY: 'Delivery',
  STOCK_DRIFT: 'Stock drift',
  ALLOCATION_MISMATCH: 'Allocation mismatch',
  ISSUE_MISMATCH: 'Issue mismatch',
  // D-74 W8: raised from a bin (storage bin details).
  BIN_CAPACITY: 'Bin capacity',
  BIN_TEMPERATURE: 'Bin temperature',
  BIN_LOCATION: 'Bin location',
  // D-77 W15
  DAMAGE: 'Damage',
  TEMPERATURE: 'Temperature',
  SCAN_MISMATCH: 'Scan mismatch',
  TRANSFER_VARIANCE: 'Transfer variance',
  RETURN: 'Return',
  COMPLIANCE: 'Compliance',
  OWNERSHIP: 'Ownership',
};
/** Statuses that count as "open" (SLA running, bins blocked, dedupe active). */
const OPEN: readonly ExceptionRow['status'][] = ['OPEN', 'IN_REVIEW', 'PENDING_APPROVAL'];
const DONE: readonly ExceptionRow['status'][] = ['RESOLVED', 'CLOSED', 'CANCELLED'];

/** Resolve actions available now (SPLIT / BACKORDER / PARTIAL_SHIP arrive with Phase 5). */
export const RESOLVE_ACTIONS = [
  'REALLOCATE',
  'RETRY_ALLOCATION',
  'RESTOCK',
  'WRITE_OFF',
  'SPLIT',
  'BACKORDER',
  'PARTIAL_SHIP',
  'CANCEL_LINES',
  'NO_ACTION',
  // D-75 W11.10: a failed delivery is re-attempted (slot) or returned to the warehouse.
  'REATTEMPT',
  'RETURN',
] as const;
export type ResolveAction = (typeof RESOLVE_ACTIONS)[number];
const DELIVERY_ACTIONS: readonly ResolveAction[] = ['REATTEMPT', 'RETURN', 'NO_ACTION'];
const STOCK_ACTIONS = RESOLVE_ACTIONS.filter((a) => a !== 'REATTEMPT' && a !== 'RETURN');

/** Rows per read of an export: every read is one round trip to the database. */
const CSV_PAGE = 1000;

/**
 * Order exceptions (W3.11): raised by the floor, jobs (reconcile, SLA) and people; each has an
 * SLA from its severity, a diagnostic and a proposal. Jobs pass a `dedupeKey`, so a problem is
 * raised once while it is open. Resolving runs the chosen action and records who did what.
 */
export class FulfilmentExceptions {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'fulfilmentRepository'
      | 'fulfilmentReadRepository'
      | 'fulfilmentSettings'
      | 'stockService'
      | 'runInTransaction'
      | 'auditService'
      | 'warehousesService'
      | 'fulfilmentOrders'
      | 'fulfilmentFefo'
      | 'fulfilmentInvoices'
      | 'fulfilmentControl'
      | 'fulfilmentHandover'
      | 'fulfilmentDelivery'
      | 'calendarService'
      | 'authClient'
      | 'stockRepository'
    >,
  ) {}

  private get repo() {
    return this.deps.fulfilmentRepository;
  }

  /** D-74: bins with an OPEN / IN_REVIEW exception (blocked for allocation). */
  async openBinIds(binIds: readonly string[], tx?: Tx): Promise<Set<string>> {
    return new Set(binIds.length === 0 ? [] : await this.repo.openBinIds(binIds, tx));
  }

  /** D-77 W20: an open COMPLIANCE exception linked to the document blocks generating it. */
  async assertNoComplianceFlag(refType: string, refId: string, tx?: Tx): Promise<void> {
    const exNo = await this.repo.openComplianceFlag(refType, refId, tx);
    if (exNo !== null)
      throw new ConflictError(`Compliance exception ${exNo} is open on this document`, {
        details: { reason: 'COMPLIANCE_FLAG', exceptionNo: exNo },
      });
  }

  /** Inside the caller's tx; returns the open exception with the same dedupe key if any. */
  async raise(tx: Tx, i: RaiseInput): Promise<ExceptionRow> {
    if (i.dedupeKey !== undefined && i.dedupeKey !== null) {
      const open = await this.repo.openByDedupe(tx, i.dedupeKey);
      if (open !== null) return open;
    }
    const severity = i.severity ?? 'MEDIUM';
    const now = new Date();
    let kg = 0;
    if (i.variantId !== undefined && i.variantId !== null && (i.impactedQty ?? 0) > 0) {
      const [v] = await this.deps.stockService.variantRows([i.variantId], tx);
      kg = ((v?.weightGrams ?? 0) * (i.impactedQty ?? 0)) / 1000;
    }
    const row = await this.repo.createException(tx, {
      exNo: await this.deps.stockService.nextDocNo(tx, 'EX'),
      type: i.type,
      cause: i.cause ?? null,
      severity,
      warehouseId: i.warehouseId,
      orderId: i.orderId ?? null,
      shipmentId: i.shipmentId ?? null,
      variantId: i.variantId ?? null,
      batchId: i.batchId ?? null,
      requiredQty: i.requiredQty ?? 0,
      availableQty: i.availableQty ?? 0,
      impactedQty: i.impactedQty ?? 0,
      impactedKg: kg.toFixed(3),
      reportedLocation: i.reportedLocation ?? null,
      binId: i.binId ?? null,
      expectedRef: i.expectedRef ?? null,
      scannedRef: i.scannedRef ?? null,
      evidenceKeys: [...(i.evidenceKeys ?? [])],
      title: i.title.slice(0, 200),
      diagnostic: (i.diagnostic ?? {}) as JsonInput,
      proposal: (i.proposal ?? {}) as JsonInput,
      slaDueAt: await this.dueAt(i.type, severity, i.warehouseId, now, tx),
      reportedBy: i.reportedBy ?? null,
      dedupeKey: i.dedupeKey ?? null,
      vendorId: i.vendorId ?? null,
    });
    if (i.links !== undefined && i.links.length > 0)
      await this.repo.addExceptionLinks(tx, row.id, i.links);
    await this.repo.bumpDaily(tx, i.warehouseId, istDay(now), { exceptionsOpened: 1 });
    return row;
  }

  /**
   * D-77 W15.07: due time from the type × severity rule in WORKING minutes (W2.09 calendar,
   * fallback Mon–Sat 09:30–18:30); without an active rule the old 24×7 hours setting applies.
   */
  async dueAt(
    type: ExType,
    severity: Severity,
    warehouseId: string,
    from: Date,
    tx?: Tx,
  ): Promise<Date> {
    const rule = await this.repo.exceptionRule(type, severity, tx);
    if (rule?.active === true)
      return this.deps.calendarService.addWorkingMinutes(warehouseId, from, rule.slaMinutes);
    const sla = await this.deps.fulfilmentSettings.get('fulfilment.exceptionSlaHours', warehouseId);
    return exceptionDue(from, severity, sla);
  }

  /** D-75: an open SHORTAGE held back auto FEFO and the confirmation invoice; resolving frees both. */
  async afterResolved(tx: Tx, e: ExceptionRow): Promise<void> {
    if (e.type !== 'SHORTAGE' || e.orderId === null) return;
    this.deps.fulfilmentInvoices.queue(e.orderId, tx);
    const s = e.shipmentId === null ? null : await this.repo.shipment(e.shipmentId, tx);
    if (s?.status === 'RELEASED') this.deps.fulfilmentControl.queueReleased(tx, s.id, s.version);
  }

  // ── W3.11 reads ──

  async kpis(caller: Caller, warehouseId: string | undefined, from?: string, to?: string) {
    const scope = this.scope(caller, warehouseId);
    const since = istStart(istDay(new Date()));
    const k = await this.deps.fulfilmentReadRepository.exceptionKpis(scope, warehouseId, since, {
      ...(from === undefined ? {} : { from: istStart(from) }),
      ...(to === undefined ? {} : { to: new Date(istStart(to).getTime() + 86_400_000) }),
    });
    return {
      open: k.open,
      critical: k.critical,
      overdue: k.overdue,
      sinceShiftStart: k.sinceToday,
      impactedKg: k.impactedKg,
      restockRequiredOrders: k.restockOrders,
      dockReturned: k.dockReturned,
      pendingApproval: k.pendingApproval,
      resolvedWithinSlaPct: pct(k.resolvedOnTime30, k.resolved30),
      crossWarehouseRouted: k.routed,
      activeReroutes: k.reroutes,
      byType: Object.fromEntries(
        (Object.keys(TYPE_LABEL) as ExType[]).map((t) => [t, k.byType[t] ?? 0]),
      ),
      tabs: [
        { key: 'all', label: 'All', count: k.open },
        ...(
          [
            'SHORTAGE',
            'PARTIAL',
            'CANCELLATION',
            'ALLOCATION_ISSUE',
            'QUALITY',
            'DELIVERY',
          ] as const
        ).map((t) => ({ key: t, label: TYPE_LABEL[t], count: k.byType[t] ?? 0 })),
      ],
      asOf: new Date().toISOString(),
    };
  }

  async list(
    caller: Caller,
    f: {
      type?: string;
      status?: string;
      severity?: string;
      q?: string;
      from?: string;
      to?: string;
      warehouseId?: string;
      customerId?: string;
      shipmentId?: string;
      orderId?: string;
      vendorId?: string;
      refType?: string;
      refId?: string;
      slaState?: string;
      assigneeId?: string;
    },
    p: Paging,
  ) {
    const scope = this.scope(caller, f.warehouseId);
    const offset = offsetOf(p);
    const filter = {
      ...f,
      ...(f.from === undefined ? {} : { fromAt: istStart(f.from) }),
      ...(f.to === undefined ? {} : { toAt: new Date(istStart(f.to).getTime() + 86_400_000) }),
    };
    const [rows, total] = await Promise.all([
      this.deps.fulfilmentReadRepository.exceptions(scope, filter, {
        limit: p.limit,
        offset,
        after: decodeCursor(p.cursor),
      }),
      offset === null
        ? Promise.resolve(undefined)
        : this.deps.fulfilmentReadRepository.exceptionsCount(scope, filter),
    ]);
    const page = toPageResult(rows, p, (r) => [r.slaDueAt?.toISOString() ?? null, r.id], total);
    const assignees = await this.assignees(page.items);
    return {
      ...page,
      items: page.items.map((r) => ({
        ...this.row(r),
        assignedTo: r.assignedTo === null ? null : (assignees.get(r.assignedTo) ?? null),
      })),
    };
  }

  /** D-78 C35: name and role of the assignees on one page. */
  private async assignees(rows: { assignedTo: string | null; warehouseId: string }[]) {
    const ids = [...new Set(rows.flatMap((r) => (r.assignedTo === null ? [] : [r.assignedTo])))];
    if (ids.length === 0)
      return new Map<string, { id: string; name: string | null; role: string | null }>();
    const warehouses = [
      ...new Set(rows.flatMap((r) => (r.assignedTo === null ? [] : [r.warehouseId]))),
    ];
    const [contacts, members] = await Promise.all([
      this.deps.authClient
        .contacts(ids)
        .catch(() => new Map<string, { fullName: string | null }>()),
      Promise.all(warehouses.map((w) => this.deps.authClient.scopeMembers(w).catch(() => []))),
    ]);
    const roles = new Map(
      members.flat().map((m) => [m.userId, m.roles[0]?.roleName ?? null] as const),
    );
    return new Map(
      ids.map(
        (id) =>
          [
            id,
            { id, name: contacts.get(id)?.fullName ?? null, role: roles.get(id) ?? null },
          ] as const,
      ),
    );
  }

  async get(caller: Caller, id: string) {
    const e = await this.repo.exception(id);
    if (e === null) throw new NotFoundError('Exception');
    caller.access.require('fulfilment.view', e.warehouseId);
    const [[ctx], links] = await Promise.all([
      this.deps.fulfilmentReadRepository.exceptionContext([e.id]),
      this.repo.exceptionLinks(e.id),
    ]);
    // D-75 06.17: the next FEFO lots a supervisor can move the line to (open stock exceptions).
    const live = e.status === 'OPEN' || e.status === 'IN_REVIEW';
    const nextFefo =
      live && e.shipmentId !== null && e.variantId !== null && !e.type.startsWith('BIN_')
        ? await this.deps.fulfilmentFefo.nextLots(
            e.shipmentId,
            e.variantId,
            Math.max(e.impactedQty, 1),
            e.binId === null ? [] : [e.binId],
          )
        : [];
    return {
      ...this.row({ ...e, ...ctx }),
      nextFefo,
      diagnostic: e.diagnostic,
      proposal: e.proposal,
      resolution: e.resolution,
      assignedTo: e.assignedTo,
      resolvedBy: e.resolvedBy,
      resolvedAt: e.resolvedAt,
      version: e.version,
      actions: e.type === 'DELIVERY' ? DELIVERY_ACTIONS : STOCK_ACTIONS,
      // D-77 W15.02 / .04 / .05
      links,
      slaMinutesLeft:
        e.slaDueAt === null || !OPEN.includes(e.status)
          ? null
          : Math.round((e.slaDueAt.getTime() - Date.now()) / 60_000),
      investigation:
        e.investigatedAt === null
          ? null
          : {
              rootCauseCode: e.rootCauseCode,
              correctiveAction: e.correctiveAction,
              inventoryImpactQty: e.inventoryImpactQty,
              costImpactPaise: e.costImpactPaise === null ? null : Number(e.costImpactPaise),
              investigatedBy: e.investigatedBy,
              investigatedAt: e.investigatedAt,
            },
      approval:
        e.approvedAt === null ? null : { approvedBy: e.approvedBy, approvedAt: e.approvedAt },
      escalation: { level: e.escalationLevel, escalatedAt: e.escalatedAt },
    };
  }

  async create(caller: Caller, input: Omit<RaiseInput, 'dedupeKey' | 'reportedBy'>) {
    await this.deps.warehousesService.requireVisible(
      caller,
      input.warehouseId,
      'inventory.exception_raise',
    );
    if (
      input.vendorId !== undefined &&
      input.vendorId !== null &&
      (await this.deps.stockRepository.vendor(input.vendorId)) === null
    )
      throw new ValidationError([{ path: 'body.vendorId', message: 'is not a known vendor' }]);
    const id = await this.deps.runInTransaction(async (tx) => {
      const e = await this.raise(tx, { ...input, reportedBy: caller.userId });
      await this.audit(tx, caller, 'exception.raised', e.id, { type: e.type, title: e.title });
      return e.id;
    });
    return this.get(caller, id);
  }

  async patch(
    caller: Caller,
    id: string,
    input: {
      status?: 'OPEN' | 'IN_REVIEW' | 'CLOSED';
      severity?: Severity;
      assignedTo?: string | null;
      expectedRef?: string | null;
      reportedLocation?: string | null;
      note?: string | null;
      expectedVersion: number;
    },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const e = await this.lock(tx, caller, id);
      if (e.version !== input.expectedVersion)
        throw new ConflictError('The exception changed', {
          details: { reason: 'VERSION_CONFLICT' },
        });
      if (DONE.includes(e.status))
        throw new ConflictError('The exception is closed', {
          details: { reason: 'INVALID_STATE' },
        });
      // D-77: a case awaiting approval leaves it only through approve / send back.
      if (e.status === 'PENDING_APPROVAL' && input.status !== undefined)
        throw new ConflictError('Approve or send back the exception first', {
          details: { reason: 'PENDING_APPROVAL' },
        });
      await this.repo.updateException(tx, id, {
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.severity === undefined
          ? {}
          : {
              severity: input.severity,
              slaDueAt: await this.dueAt(e.type, input.severity, e.warehouseId, e.createdAt, tx),
            }),
        ...(input.assignedTo === undefined ? {} : { assignedTo: input.assignedTo }),
        ...(input.expectedRef === undefined ? {} : { expectedRef: input.expectedRef }),
        ...(input.reportedLocation === undefined
          ? {}
          : { reportedLocation: input.reportedLocation }),
        ...(input.status === 'CLOSED'
          ? {
              resolvedAt: new Date(),
              resolvedBy: caller.userId,
              resolution: { action: 'CLOSED', note: input.note ?? null },
            }
          : {}),
      });
      await this.audit(tx, caller, 'exception.updated', id, input, input.note ?? null);
    });
    return this.get(caller, id);
  }

  /** Runs one resolve action and records it (W3.11 Resolve / Allocate / Restock / Re-allocate). */
  async resolve(
    caller: Caller,
    id: string,
    input: {
      action: ResolveAction;
      params?: Record<string, unknown>;
      note?: string | null;
      expectedVersion?: number;
    },
  ) {
    if (input.action === 'REATTEMPT' || input.action === 'RETURN')
      return this.resolveDelivery(caller, id, { ...input, action: input.action });
    const e = await this.repo.exception(id);
    if (e === null) throw new NotFoundError('Exception');
    caller.access.require('fulfilment.manage', e.warehouseId);
    if (DONE.includes(e.status))
      throw new ConflictError('The exception is closed', { details: { reason: 'INVALID_STATE' } });
    if (e.status === 'PENDING_APPROVAL')
      throw new ConflictError('The exception awaits approval', {
        details: { reason: 'PENDING_APPROVAL' },
      });
    const params = input.params ?? {};
    let outcome: Record<string, unknown> = {};
    switch (input.action) {
      case 'REALLOCATE': {
        if (e.orderId === null) throw this.needs('an order');
        const to = params.warehouseId;
        if (typeof to !== 'string')
          throw new ValidationError([{ path: 'body.params.warehouseId', message: 'is required' }]);
        const r = await this.deps.fulfilmentOrders.allocate(caller, e.orderId, {
          warehouseId: to,
          reason: input.note ?? `Exception ${e.exNo}`,
          ...(e.variantId === null ? {} : { variantIds: [e.variantId] }),
        });
        outcome = { reallocationId: r.id, status: r.status };
        break;
      }
      case 'RETRY_ALLOCATION': {
        if (e.shipmentId === null) throw this.needs('a shipment');
        outcome = await this.deps.fulfilmentFefo.reserve(caller, e.shipmentId, {});
        break;
      }
      case 'RESTOCK':
      case 'WRITE_OFF': {
        const positionId = params.positionId;
        const qty = params.qty;
        if (typeof positionId !== 'string' || typeof qty !== 'number')
          throw new ValidationError([
            { path: 'body.params', message: 'positionId and qty are required' },
          ]);
        // Units in RETURNED are restocked by the decision on their return, never here.
        const from =
          typeof params.from === 'string'
            ? params.from
            : input.action === 'RESTOCK'
              ? 'QUARANTINED'
              : 'DAMAGED';
        await this.deps.stockService.statusChange(caller, {
          positionId,
          from: from as never,
          to: input.action === 'RESTOCK' ? 'AVAILABLE' : 'WRITTEN_OFF',
          qty,
          reason: input.note ?? `Exception ${e.exNo}`,
        });
        outcome = { positionId, qty, from };
        break;
      }
      case 'SPLIT':
      case 'BACKORDER':
      case 'PARTIAL_SHIP':
        outcome = await this.deps.fulfilmentOrders.resolveShortage(caller, e, input.action, params);
        break;
      case 'CANCEL_LINES':
        throw new ConflictError('Cancel order lines through the order cancellation (W3.15)', {
          details: { reason: 'USE_ORDER_CANCELLATION', orderId: e.orderId },
        });
      case 'NO_ACTION':
        break;
    }
    await this.deps.runInTransaction(async (tx) => {
      await this.repo.updateException(tx, id, {
        status: 'RESOLVED',
        resolvedAt: new Date(),
        resolvedBy: caller.userId,
        resolution: {
          action: input.action,
          params,
          outcome,
          note: input.note ?? null,
        } as JsonInput,
      });
      await this.audit(
        tx,
        caller,
        'exception.resolved',
        id,
        { action: input.action, outcome },
        input.note ?? null,
      );
      await this.afterResolved(tx, e);
    });
    return this.get(caller, id);
  }

  /**
   * D-75 W11.10 REATTEMPT / RETURN of a DELIVERY exception in ONE transaction: shipment lock first
   * (the order delivery-failed takes), then the exception; version check; the resolver is not the
   * person who reported the failure (maker ≠ checker).
   */
  private async resolveDelivery(
    caller: Caller,
    id: string,
    input: {
      action: 'REATTEMPT' | 'RETURN';
      params?: Record<string, unknown>;
      note?: string | null;
      expectedVersion?: number;
    },
  ) {
    const pre = await this.repo.exception(id);
    if (pre === null) throw new NotFoundError('Exception');
    caller.access.require('logistics.delivery_exception_manage', pre.warehouseId);
    if (pre.type !== 'DELIVERY' || pre.shipmentId === null) throw this.needs('a failed delivery');
    const shipmentId = pre.shipmentId;
    await this.deps.runInTransaction(async (tx) => {
      const s = await this.repo.lockShipment(tx, shipmentId);
      if (s === null) throw new NotFoundError('Shipment');
      const e = await this.repo.lockException(tx, id);
      if (e === null) throw new NotFoundError('Exception');
      if (DONE.includes(e.status) || e.status === 'PENDING_APPROVAL')
        throw new ConflictError('The exception is closed', {
          details: { reason: 'INVALID_STATE' },
        });
      if (input.expectedVersion !== undefined && e.version !== input.expectedVersion)
        throw new ConflictError('The exception changed; reload it', {
          details: { reason: 'VERSION_CONFLICT', version: e.version },
        });
      const note = input.note ?? null;
      let outcome: Record<string, unknown>;
      if (input.action === 'REATTEMPT')
        outcome = await this.deps.fulfilmentHandover.reattemptInTx(
          tx,
          caller,
          s,
          input.params ?? {},
          note,
        );
      else {
        await this.deps.fulfilmentHandover.returnDecisionInTx(tx, caller, s);
        const buyerFault =
          typeof input.params?.buyerFault === 'boolean' ? input.params.buyerFault : null;
        await this.deps.fulfilmentDelivery.returnInTx(
          tx,
          caller,
          s,
          note ?? `Exception ${e.exNo}`,
          buyerFault,
          this.countedLots(input.params?.lots),
        );
        outcome = { decision: 'RETURN', buyerFault };
      }
      await this.closeDelivery(tx, caller, id, input.action, input.params ?? {}, outcome, note);
    });
    return this.get(caller, id);
  }

  /** The goods came back on the shipment itself, so its failed delivery needs no decision any more. */
  async returnedInTx(
    tx: Tx,
    caller: Caller,
    shipmentId: string,
    params: { buyerFault?: boolean; lots?: CountedLot[] },
    note: string,
  ): Promise<void> {
    const outcome = { decision: 'RETURN', buyerFault: params.buyerFault ?? null };
    for (const { id } of await this.repo.openDeliveryIssues(tx, shipmentId))
      await this.closeDelivery(tx, caller, id, 'RETURN', params, outcome, note);
  }

  private async closeDelivery(
    tx: Tx,
    caller: Caller,
    id: string,
    action: 'REATTEMPT' | 'RETURN',
    params: object,
    outcome: Record<string, unknown>,
    note: string | null,
  ): Promise<void> {
    await this.repo.updateException(tx, id, {
      status: 'RESOLVED',
      resolvedAt: new Date(),
      resolvedBy: caller.userId,
      resolution: { action, params, outcome, note } as JsonInput,
    });
    await this.audit(tx, caller, 'exception.resolved', id, { action, outcome }, note);
  }

  /** `params` is free-form in the resolve body, so the counted lots of a RETURN are checked here. */
  private countedLots(lots: unknown): CountedLot[] {
    if (lots === undefined) return [];
    const ok = (l: unknown): l is CountedLot => {
      const x = l as Partial<CountedLot> | null;
      return typeof x?.allocationId === 'string' && Number.isInteger(x.qty) && Number(x.qty) >= 0;
    };
    if (!Array.isArray(lots) || !lots.every(ok))
      throw new ValidationError([
        { path: 'body.params.lots', message: 'a list of { allocationId, qty }' },
      ]);
    return lots;
  }

  /** Mass actions (W3.11 "Mass re-route" / "Hold selected" / close). Each id on its own. */
  async bulk(
    caller: Caller,
    input: {
      ids: string[];
      action: 'HOLD' | 'REROUTE' | 'CLOSE' | 'ASSIGN';
      warehouseId?: string;
      assignedTo?: string;
      note?: string;
    },
  ) {
    const results: { id: string; ok: boolean; reason: string | null }[] = [];
    for (const id of new Set(input.ids)) {
      try {
        const e = await this.repo.exception(id);
        if (e === null) throw new NotFoundError('Exception');
        if (input.action === 'HOLD') {
          if (e.orderId === null) throw this.needs('an order');
          await this.deps.fulfilmentOrders.hold(caller, e.orderId, {
            reasonCode: 'OPERATIONS',
            note: input.note ?? `Exception ${e.exNo}`,
          });
        } else if (input.action === 'REROUTE')
          await this.resolve(caller, id, {
            action: 'REALLOCATE',
            params: { warehouseId: input.warehouseId },
            note: input.note ?? null,
          });
        else if (input.action === 'CLOSE')
          await this.patch(caller, id, {
            status: 'CLOSED',
            note: input.note ?? null,
            expectedVersion: e.version,
          });
        else
          await this.patch(caller, id, {
            assignedTo: input.assignedTo ?? null,
            expectedVersion: e.version,
          });
        results.push({ id, ok: true, reason: null });
      } catch (err) {
        results.push({
          id,
          ok: false,
          reason:
            (err as { details?: { reason?: string } }).details?.reason ??
            (err instanceof Error ? err.message.slice(0, 120) : 'ERROR'),
        });
      }
    }
    return { done: results.filter((r) => r.ok).length, results };
  }

  async *csv(caller: Caller, f: Parameters<FulfilmentExceptions['list']>[1]) {
    yield 'Exception,Type,Severity,Status,Order,Warehouse,SKU,Required,Available,Impacted,Impacted kg,SLA due,Created\n';
    let cursor: string | undefined;
    for (;;) {
      const page = await this.list(caller, f, {
        limit: CSV_PAGE,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const r of page.items)
        yield `${[
          r.exNo,
          r.type,
          r.severity,
          r.status,
          r.orderNo,
          r.warehouse.code,
          r.sku,
          r.requiredQty,
          r.availableQty,
          r.impactedQty,
          r.impactedKg,
          r.slaDueAt,
          r.createdAt,
        ]
          .map((v) => csvCell(v))
          .join(',')}\n`;
      if (page.nextCursor === null) return;
      cursor = page.nextCursor;
    }
  }

  // ── helpers ──

  private row(
    r: ExceptionRow & {
      orderNo?: string | null;
      customerName?: string | null;
      customerPoRef?: string | null;
      orderCancelled?: boolean;
      sku?: string | null;
      productName?: string | null;
      warehouseCode?: string | null;
      warehouseName?: string | null;
      packageSummary?: string | null;
    },
  ) {
    const now = Date.now();
    return {
      id: r.id,
      exNo: r.exNo,
      type: r.type,
      typeLabel: TYPE_LABEL[r.type],
      cause: r.cause,
      severity: r.severity,
      status: r.status,
      title: r.title,
      orderId: r.orderId,
      orderNo: r.orderNo ?? null,
      orderCancelled: r.orderCancelled ?? false,
      customerName: r.customerName ?? null,
      customerPoRef: r.customerPoRef ?? null,
      packageSummary: r.packageSummary ?? null,
      shipmentId: r.shipmentId,
      warehouse: {
        id: r.warehouseId,
        code: r.warehouseCode ?? null,
        name: r.warehouseName ?? null,
      },
      variantId: r.variantId,
      sku: r.sku ?? null,
      productName: r.productName ?? null,
      batchId: r.batchId,
      requiredQty: r.requiredQty,
      availableQty: r.availableQty,
      impactedQty: r.impactedQty,
      impactedKg: Number(r.impactedKg.toFixed(3)),
      reportedLocation: r.reportedLocation,
      expectedRef: r.expectedRef,
      scannedRef: r.scannedRef,
      evidenceKeys: r.evidenceKeys,
      vendorId: r.vendorId,
      rootCauseCode: r.rootCauseCode,
      escalationLevel: r.escalationLevel,
      slaDueAt: r.slaDueAt,
      overdue: r.slaDueAt !== null && r.slaDueAt.getTime() < now && OPEN.includes(r.status),
      createdAt: r.createdAt,
    };
  }

  private scope(caller: Caller, warehouseId?: string) {
    if (warehouseId !== undefined) caller.access.require('fulfilment.view', warehouseId);
    return caller.access.scope('fulfilment.view');
  }

  private async lock(tx: Tx, caller: Caller, id: string) {
    const e = await this.repo.lockException(tx, id);
    if (e === null) throw new NotFoundError('Exception');
    caller.access.require('fulfilment.manage', e.warehouseId);
    return e;
  }

  private needs(what: string) {
    return new ConflictError(`This exception has no ${what}`, {
      details: { reason: 'NOT_APPLICABLE' },
    });
  }

  private async audit(
    tx: Tx,
    caller: Caller,
    action: string,
    id: string,
    after: unknown,
    reason: string | null = null,
  ) {
    await this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      {
        action,
        targetType: 'exception',
        targetId: id,
        after: after as Record<string, unknown>,
        reason,
      },
    );
  }
}
