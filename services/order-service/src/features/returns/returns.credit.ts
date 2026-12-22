import { isSuperAdmin } from '@farmx/common/auth';
import { ForbiddenError, NotFoundError } from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { Actor } from '../audit/index.js';
import type { ShipmentStates } from '../orders/index.js';
import { failedDeliveryCharge } from './returns.charge.js';
import type { CnrRow } from './returns.repository.js';
import { conflict, estimatePaise, toCnrView, versionCheck } from './returns.service.js';
import type { CnrCreateInput, CnrListQuery, CnrStatus, LineQty } from './returns.types.js';

type Deps = Pick<
  Cradle,
  | 'returnsRepository'
  | 'returnsService'
  | 'ordersRepository'
  | 'orderLifecycle'
  | 'invoicesService'
  | 'auditService'
  | 'runInTransaction'
  | 'logger'
>;

/** Shipment states after gate-out: an invoice exists and may be credited. */
const LEFT_WAREHOUSE = new Set([
  'DISPATCHED',
  'OUT_FOR_DELIVERY',
  'DELIVERY_FAILED',
  'RETURNED_TO_WAREHOUSE',
  'DELIVERED',
  'FULFILLED',
]);

/**
 * W17.09 = W20.04 credit-note requests (D-77 Decision 14). Every staff credit note starts here:
 * DRAFT → PENDING_APPROVAL → APPROVED | REJECTED, DRAFT / PENDING → CANCELLED. Approval (another
 * person, invoices.approve) issues the GST credit note (`cn:cnr:<id>`) and, for REFUND, the refund
 * decision (`cnr:<id>`, capped at what is still refundable) in ONE transaction under the order
 * lock: the credit note decides the amount, so books and money always agree to the paisa.
 * D-80 P8: a failed-delivery charge is billed with its own tax invoice (`fd:cnr:<id>`) and taken
 * from the refund: credit note − charge invoice = money refunded.
 */
export class CreditNoteRequestsService {
  constructor(private readonly deps: Deps) {}

  async list(q: CnrListQuery): Promise<Paginated<ReturnType<typeof toCnrView>>> {
    const page = await this.deps.returnsRepository.listCnr(q);
    return { ...page, items: page.items.map(toCnrView) };
  }

  async get(id: string) {
    const c = await this.deps.returnsRepository.findCnr(id);
    if (c === null) throw new NotFoundError('Credit-note request');
    const history = await this.deps.auditService.history('credit_note_request', id, { limit: 50 });
    return { ...toCnrView(c), history: history.items };
  }

  /** Staff credit without a return (price correction, short supply…): starts as DRAFT. */
  async create(actor: Actor, input: CnrCreateInput, idemKey: string) {
    const repo = this.deps.returnsRepository;
    const id = await this.deps.runInTransaction(async (tx) => {
      if ((await this.deps.ordersRepository.lock(tx, input.orderId)) === null)
        throw new NotFoundError('Order');
      const key = `${actor.userId}:${idemKey}`;
      const replay = await repo.cnrIdByKey(tx, key);
      if (replay !== null) return replay;
      const order = await this.deps.ordersRepository.find(input.orderId, tx);
      if (order === null) throw new NotFoundError('Order');
      const ship = (order.shipmentStates as ShipmentStates | null)?.[input.shipmentId];
      if (ship === undefined || !LEFT_WAREHOUSE.has(ship.status))
        throw conflict(
          'Credit notes are raised on shipments that left the warehouse',
          'NOT_INVOICED',
        );
      for (const l of input.lines) {
        const line = order.lines.find((x) => x.lineNo === l.orderLineNo);
        if (line === undefined || l.qty > line.qty - line.cancelledQty)
          throw conflict(
            `Line ${String(l.orderLineNo)} cannot be credited ${String(l.qty)} units`,
            'INVALID_LINES',
            {
              orderLineNo: l.orderLineNo,
            },
          );
      }
      const newId = uuidv7();
      const requestNo = await repo.nextNo(tx, 'CNR');
      await repo.createCnr(tx, {
        id: newId,
        requestNo,
        mode: input.mode,
        orderId: order.id,
        orderNo: order.orderNo,
        shipmentId: input.shipmentId,
        reasonCode: input.reasonCode,
        reason: input.reason,
        lines: input.lines.map((l) => ({ orderLineNo: l.orderLineNo, qty: l.qty })),
        estimatePaise: BigInt(estimatePaise(order, input.lines)),
        makerId: actor.userId,
        idemKey: key,
      });
      await this.audit(
        tx,
        actor,
        newId,
        'credit_note_request.created',
        null,
        'DRAFT',
        input.reason,
      );
      return newId;
    });
    return this.get(id);
  }

  async submit(actor: Actor, id: string, expectedVersion: number) {
    await this.deps.runInTransaction(async (tx) => {
      const c = await this.locked(tx, id, expectedVersion, ['DRAFT']);
      await this.deps.returnsRepository.updateCnr(tx, id, {
        status: 'PENDING_APPROVAL',
        submittedAt: new Date(),
      });
      await this.audit(
        tx,
        actor,
        id,
        'credit_note_request.submitted',
        c.status,
        'PENDING_APPROVAL',
        null,
      );
    });
    return this.get(id);
  }

  /**
   * Issues the credit note and the refund. A repeat by the same approver after success returns the
   * request as it is (idempotent); anyone else gets 409.
   */
  async approve(actor: Actor, id: string, input: { expectedVersion: number; note?: string }) {
    const repo = this.deps.returnsRepository;
    await this.deps.runInTransaction(async (tx) => {
      const current = await repo.lockCnr(tx, id);
      if (current === null) throw new NotFoundError('Credit-note request');
      if (current.status === 'APPROVED' && current.decidedBy === actor.userId) return;
      const c = await this.locked(tx, id, input.expectedVersion, ['PENDING_APPROVAL']);
      if (c.makerId === actor.userId && !isSuperAdmin(actor))
        throw new ForbiddenError('The person who raised it cannot approve it', {
          details: { reason: 'SOD_VIOLATION' },
        });
      // Lock order: request → order → return (settle never holds a return while waiting on these).
      const order = await this.deps.ordersRepository.lock(tx, c.orderId);
      if (order === null) throw new NotFoundError('Order');
      const lines = c.lines as unknown as LineQty[];
      const credit = await this.deps.invoicesService.creditForShipment(tx, {
        orderId: c.orderId,
        shipmentId: c.shipmentId,
        lines: lines.map((l) => ({ orderLineNo: l.orderLineNo, qty: l.qty })),
        sourceRef: `cnr:${c.id}`,
        reason: `${c.requestNo}: ${c.reason}`.slice(0, 300),
        issuedBy: actor.userId,
      });
      if (credit.kind !== 'ISSUED' && c.mode === 'CREDIT_ONLY')
        throw conflict(
          credit.kind === 'NO_INVOICE'
            ? 'The shipment has no invoice to credit'
            : 'The credit-note deadline (CGST s.34) has passed',
          credit.kind,
        );
      if (credit.kind === 'TIME_BARRED')
        this.deps.logger.error(
          { requestNo: c.requestNo, invoiceDocNo: credit.invoiceDocNo },
          'ALERT credit note time-barred (CGST s.34): refund proceeds without a credit note',
        );
      const creditPaise =
        credit.kind === 'ISSUED'
          ? Number(credit.document.grandTotalPaise)
          : Number(c.estimatePaise);
      let refundPaise = 0;
      let charge: { docNo: string; totalPaise: number } | null = null;
      if (c.mode === 'REFUND') {
        if (order.activePaymentId === null)
          throw conflict('The order has no captured payment', 'NOT_PAID');
        refundPaise = Math.min(
          creditPaise,
          await this.deps.orderLifecycle.refundablePaise(tx, order),
        );
        if (credit.kind === 'ISSUED') charge = await this.charge(tx, actor, c, order, refundPaise);
        refundPaise -= charge?.totalPaise ?? 0;
        await this.deps.orderLifecycle.requestRefundInTx(tx, order, {
          source: 'RETURN',
          sourceRef: `cnr:${c.id}`,
          paymentId: order.activePaymentId,
          amountPaise: refundPaise,
          reason: `${c.requestNo}: ${c.reason}`,
          ctx: { correlationId: actor.requestId },
          requestedBy: actor.userId,
          isSystem: false,
        });
      }
      await repo.updateCnr(tx, id, {
        status: 'APPROVED',
        creditOutcome: credit.kind,
        creditNoteNo: credit.kind === 'ISSUED' ? credit.document.docNo : null,
        creditNotePaise: credit.kind === 'ISSUED' ? BigInt(creditPaise) : null,
        refundPaise: BigInt(refundPaise),
        chargePaise: BigInt(charge?.totalPaise ?? 0),
        chargeDocNo: charge?.docNo ?? null,
        decidedBy: actor.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      });
      if (c.returnId !== null) await this.deps.returnsService.onCreditDecided(tx, c.returnId, true);
      await this.audit(
        tx,
        actor,
        id,
        'credit_note_request.approved',
        c.status,
        'APPROVED',
        input.note ?? null,
        {
          creditOutcome: credit.kind,
          creditNoteNo: credit.kind === 'ISSUED' ? credit.document.docNo : null,
          refundPaise,
          chargePaise: charge?.totalPaise ?? 0,
          chargeDocNo: charge?.docNo ?? null,
        },
      );
    });
    return this.get(id);
  }

  /** The charge asked for at settlement, recomputed on the final refund (order lock held). */
  private async charge(
    tx: Tx,
    actor: Actor,
    c: CnrRow,
    order: { id: string; freight: { toFixed(digits: number): string }; freightBreakdown: unknown },
    refundPaise: number,
  ): Promise<{ docNo: string; totalPaise: number } | null> {
    if (
      c.chargePaise <= 0n ||
      (await this.deps.returnsRepository.chargedElsewhere(tx, order.id, c.id, ['APPROVED']))
    )
      return null;
    const due = failedDeliveryCharge(order, refundPaise);
    if (due === null) return null;
    const doc = await this.deps.invoicesService.chargeFailedDelivery(tx, {
      orderId: order.id,
      shipmentId: c.shipmentId,
      sourceRef: `cnr:${c.id}`,
      ...due,
      issuedBy: actor.userId,
    });
    return doc === null ? null : { docNo: doc.docNo, totalPaise: Number(doc.grandTotalPaise) };
  }

  /** PENDING_APPROVAL → REJECTED (approver ≠ maker), DRAFT / PENDING → CANCELLED (staff). */
  async close(
    actor: Actor,
    id: string,
    to: Extract<CnrStatus, 'REJECTED' | 'CANCELLED'>,
    input: { expectedVersion: number; reason: string },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const c = await this.locked(
        tx,
        id,
        input.expectedVersion,
        to === 'REJECTED' ? ['PENDING_APPROVAL'] : ['DRAFT', 'PENDING_APPROVAL'],
      );
      if (to === 'REJECTED' && c.makerId === actor.userId && !isSuperAdmin(actor))
        throw new ForbiddenError('The person who raised it cannot reject it; cancel it instead', {
          details: { reason: 'SOD_VIOLATION' },
        });
      await this.deps.returnsRepository.updateCnr(tx, id, {
        status: to,
        decidedBy: actor.userId,
        decidedAt: new Date(),
        decisionNote: input.reason,
      });
      if (c.returnId !== null)
        await this.deps.returnsService.onCreditDecided(tx, c.returnId, false);
      await this.audit(
        tx,
        actor,
        id,
        to === 'REJECTED' ? 'credit_note_request.rejected' : 'credit_note_request.cancelled',
        c.status,
        to,
        input.reason,
      );
    });
    return this.get(id);
  }

  private async locked(
    tx: Tx,
    id: string,
    expectedVersion: number,
    allowed: readonly CnrStatus[],
  ): Promise<CnrRow> {
    const c = await this.deps.returnsRepository.lockCnr(tx, id);
    if (c === null) throw new NotFoundError('Credit-note request');
    versionCheck(c, expectedVersion);
    if (!allowed.includes(c.status))
      throw conflict(`Not allowed while the request is ${c.status}`, 'INVALID_STATE', {
        status: c.status,
      });
    return c;
  }

  private audit(
    tx: Tx,
    actor: Actor,
    id: string,
    action: string,
    from: string | null,
    to: string,
    reason: string | null,
    extra: object = {},
  ) {
    return this.deps.auditService.record(tx, actor, {
      action,
      targetType: 'credit_note_request',
      targetId: id,
      before: from === null ? null : { status: from },
      after: { status: to, ...extra },
      reason,
    });
  }
}
