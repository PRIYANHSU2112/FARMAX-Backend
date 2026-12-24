import { isSuperAdmin } from '@farmx/common/auth';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import type { Tx } from '@farmx/database';
import { ORDER_EVENTS, type WarehouseReturnUpdatedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { emitOrderEvent } from '../../adapters/events.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Actor } from '../audit/index.js';
import { type OrderWithLines, type ShipmentStates, shareOf } from '../orders/index.js';
import { fromPaise, toPaise } from '../pricing/index.js';
import { failedDeliveryCharge } from './returns.charge.js';
import type { CnrRow, ReturnRow } from './returns.repository.js';
import {
  FROM_WAREHOUSE,
  type LineQty,
  MIRRORED,
  type ReturnCreateInput,
  type ReturnListQuery,
  type ReturnStatus,
} from './returns.types.js';

type Deps = Pick<
  Cradle,
  | 'returnsRepository'
  | 'ordersRepository'
  | 'auditService'
  | 'accessClient'
  | 'runInTransaction'
  | 'logger'
>;

const COLD = new Set(['CC_REF', 'CC_FRZ']);
const DELIVERED = new Set(['DELIVERED', 'FULFILLED']);
/** Settlement may start once the goods are back (RTO) or graded (customer return). */
const SETTLEABLE: Record<string, readonly ReturnStatus[]> = {
  CUSTOMER_RETURN: ['INSPECTED'],
  RTO: ['RECEIVED', 'INSPECTED'],
};

export const conflict = (message: string, reason: string, extra: object = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });
export const versionCheck = (row: { version: number }, expected: number) => {
  if (row.version !== expected)
    throw conflict('Changed by someone else; reload and retry', 'VERSION_CONFLICT', {
      currentVersion: row.version,
    });
};
const sod = () =>
  new ForbiddenError('The person who raised it cannot decide it', {
    details: { reason: 'SOD_VIOLATION' },
  });

/** Line shares of what was paid (preview; the credit note decides the final amount). */
export const estimatePaise = (order: OrderWithLines, lines: readonly LineQty[]): number =>
  lines.reduce((sum, l) => {
    const line = order.lines.find((x) => x.lineNo === l.orderLineNo);
    return line === undefined
      ? sum
      : sum + shareOf(toPaise(line.lineTotal.toFixed(2)), line.qty, l.qty);
  }, 0);

export const toReturnView = (r: ReturnRow) => ({
  id: r.id,
  returnNo: r.returnNo,
  type: r.type,
  status: r.status,
  orderId: r.orderId,
  orderNo: r.orderNo,
  shipmentId: r.shipmentId,
  userId: r.userId,
  warehouseReturnId: r.expectId,
  warehouseStatus: r.whStatus,
  reasonCode: r.reasonCode,
  remarks: r.remarks,
  biological: r.biological,
  buyerFault: r.buyerFault,
  integrityNote: r.integrityNote,
  requestedBy: r.requestedBy,
  decidedBy: r.decidedBy,
  decidedAt: r.decidedAt,
  decisionNote: r.decisionNote,
  settledAt: r.settledAt,
  closedAt: r.closedAt,
  closedBy: r.closedBy,
  units: r.lines.reduce((n, l) => n + l.qty, 0),
  lines: r.lines.map((l) => ({
    orderLineNo: l.orderLineNo,
    variantId: l.variantId,
    sku: l.sku,
    name: l.name,
    qty: l.qty,
    receivedQty: l.receivedQty,
    acceptedQty: l.acceptedQty,
  })),
  version: r.version,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

export const toCnrView = (c: CnrRow) => ({
  id: c.id,
  requestNo: c.requestNo,
  status: c.status,
  mode: c.mode,
  orderId: c.orderId,
  orderNo: c.orderNo,
  shipmentId: c.shipmentId,
  returnId: c.returnId,
  reasonCode: c.reasonCode,
  reason: c.reason,
  lines: c.lines as unknown as LineQty[],
  estimate: fromPaise(Number(c.estimatePaise)),
  creditOutcome: c.creditOutcome,
  creditNoteNo: c.creditNoteNo,
  creditNoteAmount: c.creditNotePaise === null ? null : fromPaise(Number(c.creditNotePaise)),
  refundAmount: c.refundPaise === null ? null : fromPaise(Number(c.refundPaise)),
  chargeAmount: fromPaise(Number(c.chargePaise)),
  chargeDocNo: c.chargeDocNo,
  makerId: c.makerId,
  submittedAt: c.submittedAt,
  decidedBy: c.decidedBy,
  decidedAt: c.decidedAt,
  decisionNote: c.decisionNote,
  version: c.version,
  createdAt: c.createdAt,
});

/**
 * W17 order side (D-77): staff-created customer returns, approval (biologicals need
 * returns.biological_approve + a cold-chain integrity note), settlement into a credit-note request,
 * and the warehouse snapshots that move the return through pickup / receiving / grading. Every
 * decision: return row lock + expectedVersion + audit row (+ outbox) in one transaction.
 */
export class ReturnsService {
  constructor(private readonly deps: Deps) {}

  // ── Reads ──

  async list(q: ReturnListQuery): Promise<Paginated<ReturnType<typeof toReturnView>>> {
    const page = await this.deps.returnsRepository.listReturns(q);
    return { ...page, items: page.items.map(toReturnView) };
  }

  async get(id: string) {
    const r = await this.deps.returnsRepository.findReturn(id);
    if (r === null) throw new NotFoundError('Return');
    const [requests, history] = await Promise.all([
      this.deps.returnsRepository.listCnr({ returnId: id, limit: 20 }),
      this.deps.auditService.history('order_return', id, { limit: 50 }),
    ]);
    return {
      ...toReturnView(r),
      creditNoteRequests: requests.items.map(toCnrView),
      history: history.items,
    };
  }

  async kpis() {
    const [returns, requests] = await Promise.all([
      this.deps.returnsRepository.returnCounts(),
      this.deps.returnsRepository.cnrCounts(),
    ]);
    const sum = (pred: (r: { status: string; type: string }) => boolean) =>
      returns.filter(pred).reduce((n, r) => n + r.count, 0);
    const byStatus = Object.fromEntries(
      [...new Set(returns.map((r) => r.status))].map((s) => [s, sum((r) => r.status === s)]),
    );
    return {
      awaitingApproval: sum((r) => r.status === 'REQUESTED'),
      withWarehouse: sum((r) => ['APPROVED', 'PICKUP_SCHEDULED', 'PICKED_UP'].includes(r.status)),
      toSettle: sum(
        (r) => r.status === 'INSPECTED' || (r.type === 'RTO' && r.status === 'RECEIVED'),
      ),
      settlementPending: sum((r) => r.status === 'SETTLEMENT_PENDING'),
      rtoOpen: sum(
        (r) => r.type === 'RTO' && !['SETTLED', 'CLOSED', 'CANCELLED'].includes(r.status),
      ),
      creditNotesPendingApproval: requests.find((r) => r.status === 'PENDING_APPROVAL')?.count ?? 0,
      byStatus,
    };
  }

  // ── Commands ──

  /** Staff raise a customer return of delivered units (qty ≤ delivered − other live returns). */
  async create(actor: Actor, input: ReturnCreateInput, idemKey: string) {
    const repo = this.deps.returnsRepository;
    const id = await this.deps.runInTransaction(async (tx) => {
      // The order lock serialises every return of this order (the qty cap below holds).
      if ((await this.deps.ordersRepository.lock(tx, input.orderId)) === null)
        throw new NotFoundError('Order');
      const key = `${actor.userId}:${idemKey}`;
      const replay = await repo.returnIdByKey(tx, key);
      if (replay !== null) return replay;
      const order = await this.mustOrder(tx, input.orderId);
      const ship = (order.shipmentStates as ShipmentStates | null)?.[input.shipmentId];
      if (ship === undefined || !DELIVERED.has(ship.status))
        throw conflict('Only a delivered shipment can be returned', 'NOT_DELIVERED');
      const taken = await repo.returnedQty(tx, input.shipmentId);
      const lines = input.lines.map((l) => {
        const line = order.lines.find((x) => x.lineNo === l.orderLineNo);
        const delivered = ship.deliveredLines
          .filter((d) => d.lineNo === l.orderLineNo)
          .reduce((n, d) => n + d.qty, 0);
        const returnable = delivered - (taken.get(l.orderLineNo) ?? 0);
        if (line === undefined || l.qty > returnable)
          throw conflict(
            `Line ${String(l.orderLineNo)}: only ${String(Math.max(returnable, 0))} units can be returned`,
            'QTY_EXCEEDS_DELIVERED',
            { orderLineNo: l.orderLineNo, returnable: Math.max(returnable, 0) },
          );
        return { line, qty: l.qty };
      });
      const newId = uuidv7();
      const returnNo = await repo.nextNo(tx, 'RET');
      await repo.createReturn(
        tx,
        {
          id: newId,
          returnNo,
          type: 'CUSTOMER_RETURN',
          orderId: order.id,
          orderNo: order.orderNo,
          shipmentId: input.shipmentId,
          userId: order.userId,
          reasonCode: input.reasonCode,
          remarks: input.remarks ?? null,
          biological: lines.some((l) => COLD.has(l.line.temperatureClass)),
          requestedBy: actor.userId,
          idemKey: key,
        },
        lines.map(({ line, qty }) => ({
          orderLineNo: line.lineNo,
          variantId: line.variantId,
          sku: line.sku,
          name: line.name,
          qty,
        })),
      );
      await this.deps.auditService.record(tx, actor, {
        action: 'return.requested',
        targetType: 'order_return',
        targetId: newId,
        after: { returnNo, orderNo: order.orderNo, lines: input.lines },
        reason: input.remarks ?? null,
      });
      return newId;
    });
    return this.get(id);
  }

  async approve(
    actor: Actor,
    id: string,
    input: { expectedVersion: number; integrityNote?: string; note?: string },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.locked(tx, id, input.expectedVersion, ['REQUESTED']);
      if (r.requestedBy === actor.userId && !isSuperAdmin(actor)) throw sod();
      if (r.biological) {
        if (
          !(await this.deps.accessClient.hasPermission(actor.userId, 'returns.biological_approve'))
        )
          throw new ForbiddenError('Cold-chain returns need biological approval rights', {
            details: { reason: 'BIOLOGICAL_APPROVAL_REQUIRED' },
          });
        if (input.integrityNote === undefined)
          throw new ValidationError(
            [{ path: 'body.integrityNote', message: 'required for a cold-chain return' }],
            'Cold-chain integrity assessment is required',
          );
      }
      const now = new Date();
      await this.deps.returnsRepository.updateReturn(tx, id, {
        status: 'APPROVED',
        decidedBy: actor.userId,
        decidedAt: now,
        decisionNote: input.note ?? null,
        integrityNote: input.integrityNote ?? null,
      });
      await emitOrderEvent(
        tx,
        ORDER_EVENTS.returnApproved,
        {
          returnId: r.id,
          returnNo: r.returnNo,
          orderId: r.orderId,
          orderNo: r.orderNo,
          shipmentId: r.shipmentId,
          biological: r.biological,
          lines: r.lines.map((l) => ({
            orderLineNo: l.orderLineNo,
            variantId: l.variantId,
            qty: l.qty,
          })),
          reasonCode: r.reasonCode,
          approvedAt: now.toISOString(),
        },
        actor.requestId,
      );
      await this.audit(tx, actor, r, 'return.approved', 'APPROVED', input.note ?? null);
    });
    return this.get(id);
  }

  /** REQUESTED → REJECTED (approver) or CANCELLED (staff); after approval the warehouse cancels. */
  async close(
    actor: Actor,
    id: string,
    to: 'REJECTED' | 'CANCELLED',
    input: { expectedVersion: number; reason: string },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.locked(tx, id, input.expectedVersion, ['REQUESTED']);
      await this.deps.returnsRepository.updateReturn(tx, id, {
        status: to,
        decidedBy: actor.userId,
        decidedAt: new Date(),
        decisionNote: input.reason,
      });
      await this.audit(
        tx,
        actor,
        r,
        to === 'REJECTED' ? 'return.rejected' : 'return.cancelled',
        to,
        input.reason,
      );
    });
    return this.get(id);
  }

  /** Goods back (RTO) or graded (customer return) → credit-note request PENDING_APPROVAL. */
  async settle(
    actor: Actor,
    id: string,
    input: {
      expectedVersion: number;
      mode: 'REFUND' | 'CREDIT_ONLY';
      lines: LineQty[];
      reason: string;
      waiveCharge?: boolean;
    },
  ) {
    const repo = this.deps.returnsRepository;
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.locked(tx, id, input.expectedVersion, ['RECEIVED', 'INSPECTED']);
      if (!(SETTLEABLE[r.type] ?? []).includes(r.status))
        throw conflict('A customer return is settled after grading', 'INVALID_STATE', {
          status: r.status,
        });
      for (const l of input.lines) {
        const line = r.lines.find((x) => x.orderLineNo === l.orderLineNo);
        // A failed delivery is credited in full: units that did not come back never reached the buyer.
        const eligible = line === undefined ? 0 : r.type === 'RTO' ? line.qty : line.acceptedQty;
        if (l.qty > eligible)
          throw conflict(
            `Line ${String(l.orderLineNo)}: only ${String(eligible)} units are eligible for credit`,
            'QTY_NOT_ELIGIBLE',
            { orderLineNo: l.orderLineNo, eligible },
          );
      }
      const order = await this.mustOrder(tx, r.orderId);
      const estimate = estimatePaise(order, input.lines);
      const chargePaise = await this.chargeFor(tx, r, order, input, estimate);
      const cnrId = uuidv7();
      const requestNo = await repo.nextNo(tx, 'CNR');
      const now = new Date();
      await repo.createCnr(tx, {
        id: cnrId,
        requestNo,
        status: 'PENDING_APPROVAL',
        mode: input.mode,
        orderId: r.orderId,
        orderNo: r.orderNo,
        shipmentId: r.shipmentId,
        returnId: r.id,
        reasonCode: r.type === 'RTO' ? 'RTO' : 'RETURN',
        reason: input.reason,
        lines: input.lines.map((l) => ({ orderLineNo: l.orderLineNo, qty: l.qty })),
        estimatePaise: BigInt(estimate),
        chargePaise: BigInt(chargePaise),
        makerId: actor.userId,
        submittedAt: now,
      });
      await repo.updateReturn(tx, id, { status: 'SETTLEMENT_PENDING' });
      await this.audit(
        tx,
        actor,
        r,
        'return.settlement_requested',
        'SETTLEMENT_PENDING',
        input.reason,
        {
          requestNo,
          chargePaise,
          ...(input.waiveCharge === true ? { chargeWaived: true } : {}),
        },
      );
      await this.deps.auditService.record(tx, actor, {
        action: 'credit_note_request.submitted',
        targetType: 'credit_note_request',
        targetId: cnrId,
        after: {
          requestNo,
          returnNo: r.returnNo,
          mode: input.mode,
          lines: input.lines,
          chargePaise,
        },
        reason: input.reason,
      });
    });
    return this.get(id);
  }

  /**
   * D-80 P8: an RTO the warehouse marked as the buyer's fault, refunded → the failed-delivery charge
   * (a preview here; the approval computes the final one). One charge per order.
   */
  private async chargeFor(
    tx: Tx,
    r: ReturnRow,
    order: OrderWithLines,
    input: { mode: string; waiveCharge?: boolean },
    estimate: number,
  ): Promise<number> {
    if (r.type !== 'RTO' || !r.buyerFault || input.mode !== 'REFUND' || input.waiveCharge === true)
      return 0;
    const taken = await this.deps.returnsRepository.chargedElsewhere(tx, order.id, null, [
      'PENDING_APPROVAL',
      'APPROVED',
    ]);
    return taken ? 0 : (failedDeliveryCharge(order, estimate)?.totalPaise ?? 0);
  }

  /** SETTLED → CLOSED, or RECEIVED / INSPECTED → CLOSED when no credit is due (reason). */
  async finish(actor: Actor, id: string, input: { expectedVersion: number; reason?: string }) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.locked(tx, id, input.expectedVersion, [
        'SETTLED',
        'RECEIVED',
        'INSPECTED',
      ]);
      if (r.status !== 'SETTLED' && input.reason === undefined)
        throw new ValidationError(
          [{ path: 'body.reason', message: 'required when closing without a settlement' }],
          'Say why no credit is due',
        );
      await this.deps.returnsRepository.updateReturn(tx, id, {
        status: 'CLOSED',
        closedAt: new Date(),
        closedBy: actor.userId,
      });
      await this.audit(tx, actor, r, 'return.closed', 'CLOSED', input.reason ?? null);
    });
    return this.get(id);
  }

  // ── Credit-note request hooks (same transaction, return row locked here) ──

  async onCreditDecided(tx: Tx, returnId: string, approved: boolean): Promise<void> {
    const r = await this.deps.returnsRepository.lockReturn(tx, returnId);
    if (r?.status !== 'SETTLEMENT_PENDING') return;
    await this.deps.returnsRepository.updateReturn(
      tx,
      returnId,
      approved
        ? { status: 'SETTLED', settledAt: new Date() }
        : { status: r.whStatus === 'RECEIVED' ? 'RECEIVED' : 'INSPECTED' },
    );
  }

  // ── Warehouse snapshots (inbox transaction) ──

  async onWarehouseUpdate(tx: Tx, d: WarehouseReturnUpdatedV1): Promise<void> {
    const repo = this.deps.returnsRepository;
    let r = await repo.lockReturnByExpect(tx, d.returnId);
    if (r === null && d.orderReturnId !== null) r = await repo.lockReturn(tx, d.orderReturnId);
    if (r === null) {
      if (d.type === 'RTO') await this.createRto(tx, d);
      else
        this.deps.logger.warn({ returnId: d.returnId }, 'warehouse return without an order return');
      return;
    }
    if (d.version <= r.whVersion) return;
    for (const l of d.lines)
      await repo.setLineQty(tx, r.id, l.orderLineNo, l.receivedQty, l.acceptedQty);
    const next = FROM_WAREHOUSE[d.status];
    const move =
      next !== undefined &&
      next !== r.status &&
      MIRRORED.includes(r.status) &&
      (next === 'CANCELLED' || MIRRORED.indexOf(next) > MIRRORED.indexOf(r.status));
    await repo.applySnapshot(tx, r.id, {
      whVersion: d.version,
      whStatus: d.status,
      expectId: d.returnId,
      status: move ? next : undefined,
    });
  }

  private async createRto(tx: Tx, d: WarehouseReturnUpdatedV1): Promise<void> {
    const order = await this.deps.ordersRepository.find(d.orderId, tx);
    if (order === null) {
      this.deps.logger.error(
        { orderId: d.orderId, returnId: d.returnId },
        'RTO for an unknown order',
      );
      return;
    }
    const id = uuidv7();
    const returnNo = await this.deps.returnsRepository.nextNo(tx, 'RET');
    const lines = d.lines.flatMap((l) => {
      const line = order.lines.find((x) => x.lineNo === l.orderLineNo);
      return line === undefined ? [] : [{ line, l }];
    });
    await this.deps.returnsRepository.createReturn(
      tx,
      {
        id,
        returnNo,
        type: 'RTO',
        status: FROM_WAREHOUSE[d.status] ?? 'RECEIVED',
        orderId: order.id,
        orderNo: order.orderNo,
        shipmentId: d.shipmentId,
        userId: order.userId,
        expectId: d.returnId,
        whVersion: d.version,
        whStatus: d.status,
        reasonCode: 'DELIVERY_FAILED',
        biological: lines.some(({ line }) => COLD.has(line.temperatureClass)),
        buyerFault: d.buyerFault ?? false,
      },
      lines.map(({ line, l }) => ({
        orderLineNo: line.lineNo,
        variantId: line.variantId,
        sku: line.sku,
        name: line.name,
        qty: l.qty,
        receivedQty: l.receivedQty,
        acceptedQty: l.acceptedQty,
      })),
    );
  }

  // ── helpers ──

  private async mustOrder(tx: Tx, orderId: string): Promise<OrderWithLines> {
    const order = await this.deps.ordersRepository.find(orderId, tx);
    if (order === null) throw new NotFoundError('Order');
    return order;
  }

  private async locked(
    tx: Tx,
    id: string,
    expectedVersion: number,
    allowed: readonly ReturnStatus[],
  ): Promise<ReturnRow> {
    const r = await this.deps.returnsRepository.lockReturn(tx, id);
    if (r === null) throw new NotFoundError('Return');
    versionCheck(r, expectedVersion);
    if (!allowed.includes(r.status))
      throw conflict(`Not allowed while the return is ${r.status}`, 'INVALID_STATE', {
        status: r.status,
      });
    return r;
  }

  private audit(
    tx: Tx,
    actor: Actor,
    r: ReturnRow,
    action: string,
    to: string,
    reason: string | null,
    extra: object = {},
  ) {
    return this.deps.auditService.record(tx, actor, {
      action,
      targetType: 'order_return',
      targetId: r.id,
      before: { status: r.status, version: r.version },
      after: { status: to, ...extra },
      reason,
    });
  }
}
