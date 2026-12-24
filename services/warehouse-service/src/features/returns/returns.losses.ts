import { isSuperAdmin } from '@farmx/common/auth';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, toPageResult } from '../../middleware/paging.js';
import type { Actor } from '../audit/index.js';
import { toPaise } from '../receiving/index.js';
import { isVendorOwned } from '../stock/index.js';
import type { LossCaseRow } from './returns.losses.repository.js';
import { type BEARERS, missingLots } from './returns.rules.js';
import type { LotBack, ShipmentFacts } from './returns.service.js';

/** Units of one lot still missing. */
export interface LossLine {
  allocationId: string;
  lineNo: number;
  orderLineNo: number;
  variantId: string;
  batchId: string;
  positionId: string;
  ownerType: string;
  vendorId: string | null;
  qty: number;
  unitPricePaise: number;
}
type Payer = (typeof BEARERS)[number];
type Lot = Omit<LotBack, 'back'> & { missing: number };

const LABEL: Record<string, string> = {
  OPEN: 'To decide',
  SUBMITTED: 'Waiting for approval',
  CONFIRMED: 'Loss confirmed',
  FOUND: 'Found again',
  CANCELLED: 'Delivered in full',
};
const actorOf = (c: Caller): Actor => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const conflict = (message: string, reason: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });
const linesOf = (c: LossCaseRow) => c.lines as unknown as LossLine[];
const totals = (lines: readonly LossLine[]) => ({
  lines: lines as never,
  units: lines.reduce((n, l) => n + l.qty, 0),
  valuePaise: BigInt(lines.reduce((n, l) => n + l.qty * l.unitPricePaise, 0)),
});

/**
 * D-84 loss cases (LC-): units that left on a shipment and neither reached the buyer nor came back.
 * The system opens one per shipment. Staff say who pays, with a reason; an approver (WRITE_OFF tier,
 * GLOBAL, another person from tier 2) confirms, and only that settles the vendor's sale: until then
 * the vendor's money for these units waits. Units that turn up again come in as a FOUND return.
 * Lock order: shipment, then case, then return / title events / stock.
 */
export class LossCases {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'lossCasesRepository'
      | 'wmsReturns'
      | 'fulfilmentRepository'
      | 'titleEvents'
      | 'stockRepository'
      | 'stockService'
      | 'stockEngine'
      | 'approvalsService'
      | 'auditService'
      | 'runInTransaction'
    >,
  ) {}

  private get repo() {
    return this.deps.lossCasesRepository;
  }

  // ── opened by the system (fulfilment, shipment locked) ──

  /** Delivered with units missing. `delivered` = units the buyer took, per shipment line. */
  async shortInTx(
    tx: Tx,
    actor: Actor,
    s: ShipmentFacts,
    delivered: ReadonlyMap<number, number>,
  ): Promise<void> {
    if (s.lines.every((l) => (delivered.get(l.lineNo) ?? 0) >= l.dispatchedQty)) return;
    const lots = await this.withOwner(
      tx,
      (await this.deps.fulfilmentRepository.allocations(s.id, tx)).filter(
        (a) => a.status === 'ISSUED',
      ),
    );
    // Vendor-owned lots are delivered first: the same rule decides which vendor gets paid.
    const inOrder = [
      ...lots.filter((l) => isVendorOwned(l.ownerType)),
      ...lots.filter((l) => !isVendorOwned(l.ownerType)),
    ];
    await this.openInTx(tx, actor, s, 'SHORT', missingLots(inOrder, delivered));
  }

  async openInTx(
    tx: Tx,
    actor: Actor,
    s: ShipmentFacts,
    kind: 'SHORT' | 'LOST',
    lots: readonly Lot[],
  ): Promise<void> {
    const missing = lots.filter((l) => l.missing > 0);
    if (missing.length === 0) return;
    const lines: LossLine[] = (await this.withOwner(tx, missing)).map((l) => {
      const line = s.lines.find((x) => x.lineNo === l.lineNo);
      return {
        allocationId: l.id,
        lineNo: l.lineNo,
        orderLineNo: line?.orderLineNo ?? 0,
        variantId: l.variantId,
        batchId: l.batchId,
        positionId: l.positionId,
        ownerType: l.ownerType,
        vendorId: l.vendorId,
        qty: l.missing,
        unitPricePaise: toPaise(line?.unitPrice.toString() ?? '0'),
      };
    });
    const id = uuidv7();
    const caseNo = await this.deps.stockService.nextDocNo(tx, 'LC');
    const sum = totals(lines);
    await this.repo.create(tx, {
      id,
      caseNo,
      shipmentId: s.id,
      shipmentNo: s.shipmentNo,
      orderId: s.orderId,
      warehouseId: s.warehouseId,
      kind,
      ...sum,
    });
    await this.deps.auditService.record(tx, actor, {
      action: 'loss_case.opened',
      targetType: 'loss_case',
      targetId: id,
      after: { caseNo, shipmentNo: s.shipmentNo, kind, units: sum.units },
    });
  }

  /**
   * "The buyer did get everything" (settlement of a short delivery): the missing units are sold after
   * all and the vendor is paid for them. Refused once the loss is confirmed or units turned up here.
   */
  async deliveredInFullInTx(
    tx: Tx,
    actor: Actor,
    shipmentId: string,
    missing: number,
  ): Promise<void> {
    const c = await this.repo.lock(tx, { shipmentId });
    if (c === null) return;
    if (c.status === 'CONFIRMED')
      throw conflict(`${c.caseNo}: the loss of these units is confirmed already`, 'LOSS_CONFIRMED');
    if (c.units !== missing || c.status === 'FOUND')
      throw conflict(`${c.caseNo}: some of the missing units came back to us`, 'UNITS_FOUND');
    await this.decide(tx, c, 'BUYER');
    await this.repo.update(tx, c.id, {
      status: 'CANCELLED',
      decidedBy: actor.userId,
      decidedAt: new Date(),
    });
    await this.audit(tx, actor, c, 'loss_case.cancelled', { reason: 'Delivered in full' });
  }

  // ── staff ──

  /** Say who pays and why; the approval tier follows the units and their selling value. */
  async submit(
    caller: Caller,
    id: string,
    input: { expectedVersion: number; borneBy: Payer; reason: string; evidenceKeys?: string[] },
  ) {
    return this.change(
      caller,
      id,
      input.expectedVersion,
      'returns.manage',
      ['OPEN'],
      async (tx, c) => {
        const tier = await this.deps.approvalsService.evaluate(
          'WRITE_OFF',
          { units: c.units, pct: null, value: Number(c.valuePaise) / 100 },
          tx,
        );
        await this.repo.update(tx, id, {
          status: 'SUBMITTED',
          borneBy: input.borneBy,
          reason: input.reason,
          evidenceKeys: input.evidenceKeys ?? [],
          submittedBy: caller.userId,
          submittedAt: new Date(),
          approvalTier: tier.tier,
          requiredPermission: tier.permission,
          decidedBy: null,
          decidedAt: null,
          decisionNote: null,
        });
        return {
          action: 'loss_case.submitted',
          after: { borneBy: input.borneBy, units: c.units },
          reason: input.reason,
        };
      },
    );
  }

  async confirm(
    caller: Caller,
    id: string,
    input: { expectedVersion: number; note?: string | null },
  ) {
    return this.change(caller, id, input.expectedVersion, null, ['SUBMITTED'], async (tx, c) => {
      this.requireApprover(caller, c);
      await this.decide(tx, c, c.borneBy as Payer);
      await this.repo.update(tx, id, {
        status: 'CONFIRMED',
        decidedBy: caller.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      });
      return {
        action: 'loss_case.confirmed',
        after: { borneBy: c.borneBy, units: c.units, valuePaise: Number(c.valuePaise) },
        reason: input.note ?? null,
      };
    });
  }

  /** Back to the warehouse with a reason. */
  async reject(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    return this.change(caller, id, input.expectedVersion, null, ['SUBMITTED'], async (tx, c) => {
      this.requireApprover(caller, c);
      await this.repo.update(tx, id, {
        status: 'OPEN',
        decidedBy: caller.userId,
        decidedAt: new Date(),
        decisionNote: input.reason,
      });
      return { action: 'loss_case.rejected', reason: input.reason };
    });
  }

  /** Units turned up at the warehouse: they come in as a FOUND return (grading, then who pays). */
  async found(
    caller: Caller,
    id: string,
    input: {
      expectedVersion: number;
      lines?: { allocationId: string; qty: number }[];
      note: string;
    },
  ) {
    const pre = await this.visible(caller, id);
    const s = await this.deps.fulfilmentRepository.shipment(pre.shipmentId);
    if (s === null) throw new NotFoundError('Shipment');
    return this.change(
      caller,
      id,
      input.expectedVersion,
      'inventory.receive',
      ['OPEN', 'SUBMITTED'],
      async (tx, c) => {
        const lines = linesOf(c);
        const back = new Map((input.lines ?? lines).map((l) => [l.allocationId, l.qty] as const));
        for (const [allocationId, qty] of back) {
          const have = lines.find((l) => l.allocationId === allocationId)?.qty ?? 0;
          if (qty > have)
            throw new ValidationError([
              {
                path: 'body.lines',
                message: `at most ${String(have)} units of this lot are missing`,
              },
            ]);
        }
        const found = lines.flatMap((l) => {
          const qty = back.get(l.allocationId) ?? 0;
          return qty === 0 ? [] : [{ ...l, id: l.allocationId, back: qty, qty }];
        });
        await this.deps.stockEngine.apply(
          tx,
          found.map((l) => ({
            type: 'RETURN' as const,
            from: 'DISPATCHED' as const,
            to: 'RETURNED' as const,
            qty: l.back,
            target: { id: l.positionId },
            shipmentId: c.shipmentId,
          })),
          {
            commandId: uuidv7(),
            kind: 'RETURN',
            refType: 'SHIPMENT',
            refId: c.shipmentId,
            refNo: c.shipmentNo,
            reason: `${c.caseNo}: ${input.note}`,
            actorUserId: caller.userId,
            requestId: caller.requestId,
            enforce: 'system',
          },
        );
        const returnId = await this.deps.wmsReturns.foundInTx(
          tx,
          caller,
          s,
          `found:${c.id}:${String(c.version)}`,
          found,
        );
        const rest = totals(
          lines.flatMap((l) => {
            const qty = l.qty - (back.get(l.allocationId) ?? 0);
            return qty === 0 ? [] : [{ ...l, qty }];
          }),
        );
        // What was submitted no longer fits the units left, so it is decided again.
        await this.repo.update(tx, id, {
          ...rest,
          status: rest.units === 0 ? 'FOUND' : 'OPEN',
          submittedBy: null,
          submittedAt: null,
        });
        return {
          action: 'loss_case.found',
          after: { returnId, found: found.reduce((n, l) => n + l.back, 0), missing: rest.units },
          reason: input.note,
        };
      },
    );
  }

  async list(caller: Caller, q: { warehouseId?: string; status?: string; q?: string }, p: Paging) {
    if (q.warehouseId !== undefined) caller.access.require('returns.view', q.warehouseId);
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.list(caller.access.scope('returns.view'), {
      ...q,
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const page = toPageResult(rows, { limit: p.limit }, (c) => [c.id]);
    return { ...page, items: page.items.map((c) => this.summary(c)) };
  }

  async get(caller: Caller, id: string) {
    const c = await this.visible(caller, id);
    const lines = linesOf(c);
    const [variants, batches, history] = await Promise.all([
      this.deps.stockService.projection(lines.map((l) => l.variantId)),
      this.deps.stockService.batchFacts(lines.map((l) => l.batchId)),
      this.deps.auditService.forTargets([c.id], null, 100),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const b = new Map(batches.map((x) => [x.id, x]));
    return {
      ...this.summary(c),
      lines: lines.map((l) => ({
        allocationId: l.allocationId,
        lineNo: l.lineNo,
        orderLineNo: l.orderLineNo,
        variantId: l.variantId,
        batchId: l.batchId,
        ownerType: l.ownerType,
        vendorId: l.vendorId,
        qty: l.qty,
        unitPricePaise: l.unitPricePaise,
        sku: v.get(l.variantId)?.sku ?? null,
        name: v.get(l.variantId)?.name ?? null,
        batchNo: b.get(l.batchId)?.batchNo ?? null,
      })),
      evidenceKeys: c.evidenceKeys,
      submittedBy: c.submittedBy,
      submittedAt: c.submittedAt,
      decidedBy: c.decidedBy,
      decisionNote: c.decisionNote,
      history,
    };
  }

  // ── helpers ──

  private decide(tx: Tx, c: LossCaseRow, borneBy: Payer | 'BUYER') {
    return this.deps.titleEvents.decideInTx(tx, {
      sourceType: 'LOSS_CASE',
      shipmentId: c.shipmentId,
      refNo: c.caseNo,
      units: linesOf(c).map((l) => ({
        sourceId: c.id,
        eventKey: l.allocationId,
        allocationId: l.allocationId,
        qty: l.qty,
        borneBy,
      })),
    });
  }

  private async withOwner<T extends { positionId: string }>(tx: Tx, lots: readonly T[]) {
    const out: (T & { ownerType: string; vendorId: string | null })[] = [];
    for (const l of lots) {
      const p = await this.deps.stockRepository.position(l.positionId, tx);
      out.push({ ...l, ownerType: p?.ownerType ?? 'FARMX', vendorId: p?.vendorId ?? null });
    }
    return out;
  }

  private requireApprover(caller: Caller, c: LossCaseRow): void {
    const key = c.requiredPermission ?? 'inventory.write_off';
    if (!caller.access.isGlobal(key)) throw new ForbiddenError(`Needs an approver (${key})`);
    if ((c.approvalTier ?? 1) >= 2 && c.submittedBy === caller.userId && !isSuperAdmin(caller))
      throw new ForbiddenError('Another person must confirm a loss of this size', {
        details: { reason: 'SOD_VIOLATION' },
      });
  }

  private async visible(caller: Caller, id: string): Promise<LossCaseRow> {
    const c = await this.repo.find(id);
    if (c === null || !caller.access.can('returns.view', c.warehouseId))
      throw new NotFoundError('Loss case');
    return c;
  }

  private async change(
    caller: Caller,
    id: string,
    expectedVersion: number,
    /** Warehouse permission; null = the approver check is in the step. */
    permission: string | null,
    allowed: readonly string[],
    step: (
      tx: Tx,
      c: LossCaseRow,
    ) => Promise<{ action: string; after?: object; reason?: string | null }>,
  ) {
    await this.visible(caller, id);
    await this.deps.runInTransaction(async (tx) => {
      const c = await this.repo.lock(tx, { id });
      if (c === null) throw new NotFoundError('Loss case');
      if (permission !== null) caller.access.require(permission, c.warehouseId);
      if (c.version !== expectedVersion)
        throw conflict('This case changed meanwhile; reload', 'VERSION_CONFLICT', {
          currentVersion: c.version,
        });
      if (!allowed.includes(c.status))
        throw conflict(`The case is ${LABEL[c.status] ?? c.status}`, 'INVALID_STATE', {
          status: c.status,
        });
      const out = await step(tx, c);
      await this.audit(tx, actorOf(caller), c, out.action, out);
    });
    return this.get(caller, id);
  }

  private audit(
    tx: Tx,
    actor: Actor,
    c: LossCaseRow,
    action: string,
    d: { after?: object; reason?: string | null },
  ) {
    return this.deps.auditService.record(tx, actor, {
      action,
      targetType: 'loss_case',
      targetId: c.id,
      before: { status: c.status },
      after: { caseNo: c.caseNo, ...d.after },
      reason: d.reason ?? null,
    });
  }

  private summary(c: LossCaseRow) {
    return {
      id: c.id,
      caseNo: c.caseNo,
      kind: c.kind as 'SHORT' | 'LOST',
      status: c.status as 'OPEN' | 'SUBMITTED' | 'CONFIRMED' | 'FOUND' | 'CANCELLED',
      statusLabel: LABEL[c.status] ?? c.status,
      shipmentId: c.shipmentId,
      shipmentNo: c.shipmentNo,
      orderId: c.orderId,
      warehouseId: c.warehouseId,
      units: c.units,
      valuePaise: Number(c.valuePaise),
      borneBy: c.borneBy as Payer | null,
      reason: c.reason,
      approval:
        c.requiredPermission === null
          ? null
          : { tier: c.approvalTier, permission: c.requiredPermission },
      decidedAt: c.decidedAt,
      version: c.version,
      createdAt: c.createdAt,
    };
  }
}
