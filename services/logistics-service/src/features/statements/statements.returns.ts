import { ForbiddenError, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { type Caller, actorOf } from '../../middleware/guards.js';
import { conflict, indiaToday, toDate, ymd } from '../../middleware/http.js';
import { requireAt } from '../../middleware/scope.js';
import type { PaymentRow, StatementRow } from './statements.repository.js';
import { paymentView } from './statements.views.js';

const RELEASE_KEY = 'logistics.payout_release';

export interface ReturnInput {
  returnedOn: string;
  reference?: string;
  reason: string;
  proofReceipt: string;
}

/**
 * D-84: the bank sent a payment made by hand back. The person who pays drivers reports it with a
 * proof, someone else confirms it, and the statement is APPROVED again: it is paid once more under
 * a new bank reference. RazorpayX reports its own reversals (`payout.status_changed.v1`).
 */
export class PaymentReturnsService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'statementsRepository'
      | 'statementsService'
      | 'mediaClient'
      | 'auditService'
      | 'runInTransaction'
    >,
  ) {}

  async list(q: { status?: string; cursor?: string; limit: number }) {
    const rows = await this.deps.statementsRepository.returns(q.status, q.cursor, q.limit + 1);
    const page = rows.slice(0, q.limit);
    const statements = new Map(
      (
        await this.deps.statementsRepository.byIds([...new Set(page.map((p) => p.statementId))])
      ).map((s) => [s.id, s]),
    );
    return {
      items: page.map((p) => this.view(p, statements.get(p.statementId) ?? null)),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async get(id: string) {
    const p = await this.deps.statementsRepository.payment(id);
    if (p?.returnStatus == null) throw new NotFoundError('Returned payment');
    const [st, urls] = await Promise.all([
      this.deps.statementsRepository.find(p.statementId),
      this.deps.mediaClient.signRead(p.returnProofKey === null ? [] : [p.returnProofKey]),
    ]);
    return { ...this.view(p, st), proofUrl: urls[p.returnProofKey ?? ''] ?? null };
  }

  /** The last payment of a PAID statement did not arrive. Reported by whoever may pay the driver. */
  async report(caller: Caller, statementId: string, input: ReturnInput) {
    const d = this.deps;
    if (input.returnedOn > indiaToday())
      throw new ValidationError([{ path: 'body.returnedOn', message: 'cannot be in the future' }]);
    const proof = d.mediaClient.verify(
      input.proofReceipt,
      caller.userId,
      'body.proofReceipt',
      'bank_proof',
    );
    const id = await d.runInTransaction(async (tx) => {
      const st = await d.statementsRepository.lock(tx, statementId);
      if (st === null) throw new NotFoundError('Statement');
      requireAt(caller, RELEASE_KEY, st.warehouseId, 'Statement');
      if (st.status !== 'PAID') throw conflict('INVALID_STATE', `The statement is ${st.status}`);
      const last = (await d.statementsRepository.paymentsOf(st.id, tx)).at(-1);
      if (last === undefined) throw conflict('NOTHING_PAID', 'Nothing was paid for this day');
      if (last.payoutId !== null)
        throw conflict('PAID_BY_RAZORPAYX', 'RazorpayX reports its own returned payouts');
      if (last.returnStatus === 'REQUESTED')
        throw conflict('RETURN_EXISTS', 'This payment is already reported as returned');
      if (input.returnedOn < indiaToday(last.paidAt))
        throw new ValidationError([
          { path: 'body.returnedOn', message: 'must not be before the payment' },
        ]);
      await d.statementsRepository.updatePayment(tx, last.id, {
        returnStatus: 'REQUESTED',
        returnedOn: toDate(input.returnedOn),
        returnReference: input.reference ?? null,
        returnReason: input.reason,
        returnProofKey: proof.key,
        returnBy: caller.userId,
        returnAt: new Date(),
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
      });
      await d.auditService.record(tx, actorOf(caller), {
        action: 'statement.payment_return_reported',
        targetType: 'statement',
        targetId: st.id,
        warehouseId: st.warehouseId,
        reason: input.reason,
        after: { utr: last.utr, amountPaise: last.amountPaise, returnedOn: input.returnedOn },
      });
      return last.id;
    });
    return this.get(id);
  }

  /** The money is back: the statement waits for a new payment. */
  approve(caller: Caller, id: string, note?: string) {
    return this.decide(caller, id, 'RETURNED', note ?? null, async (tx, st) => {
      if (st.status !== 'PAID') throw conflict('INVALID_STATE', `The statement is ${st.status}`);
      await this.deps.statementsRepository.update(tx, st.id, {
        status: 'APPROVED',
        utr: null,
        paidAt: null,
        releasedBy: null,
        payoutMethod: null,
        payoutNote: null,
        payeeBankAccountId: null,
      });
      await this.deps.statementsService.emit(
        tx,
        { ...st, status: 'PAYMENT_RETURNED' },
        caller.requestId,
      );
    });
  }

  /** The driver did get the money: the statement stays PAID. */
  reject(caller: Caller, id: string, reason: string) {
    return this.decide(caller, id, 'REJECTED', reason, () => Promise.resolve());
  }

  private async decide(
    caller: Caller,
    id: string,
    to: 'RETURNED' | 'REJECTED',
    note: string | null,
    effect: (tx: Tx, st: StatementRow) => Promise<void>,
  ) {
    const d = this.deps;
    await d.runInTransaction(async (tx) => {
      const statementId = (await d.statementsRepository.payment(id, tx))?.statementId;
      const st =
        statementId === undefined ? null : await d.statementsRepository.lock(tx, statementId);
      // Read again under the statement's lock.
      const p = await d.statementsRepository.payment(id, tx);
      if (st === null || p?.returnStatus == null) throw new NotFoundError('Returned payment');
      if (p.returnStatus !== 'REQUESTED')
        throw conflict('INVALID_STATE', `The report is ${p.returnStatus}`);
      if (p.returnBy === caller.userId)
        throw new ForbiddenError('You reported this payment; another person must decide', {
          details: { reason: 'SAME_PERSON' },
        });
      await effect(tx, st);
      await d.statementsRepository.updatePayment(tx, id, {
        returnStatus: to,
        decidedBy: caller.userId,
        decidedAt: new Date(),
        decisionNote: note,
      });
      await d.auditService.record(tx, actorOf(caller), {
        action:
          to === 'RETURNED' ? 'statement.payment_returned' : 'statement.payment_return_rejected',
        targetType: 'statement',
        targetId: st.id,
        warehouseId: st.warehouseId,
        reason: note,
        before: { returnStatus: p.returnStatus },
        after: { returnStatus: to, utr: p.utr, amountPaise: p.amountPaise },
      });
    });
    return this.get(id);
  }

  private view(p: PaymentRow, st: StatementRow | null) {
    const { returnStatus, ...payment } = paymentView(p);
    return {
      ...payment,
      status: returnStatus,
      statementId: p.statementId,
      statementNo: st?.statementNo ?? null,
      date: ymd(st?.date),
      driverId: p.driverId,
      warehouseId: p.warehouseId,
    };
  }
}
