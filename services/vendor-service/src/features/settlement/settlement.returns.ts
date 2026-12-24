import { ValidationError } from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitVendorEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import type { Page, PaymentReturnRow } from './settlement.repository.js';
import type { Decide } from './settlement.runs.js';
import {
  actorOf,
  atVersion,
  conflict,
  found,
  inStatus,
  pageOf,
  plain,
  samePerson,
} from './settlement.shared.js';
import { inr } from './settlement.vendor.js';

export interface ReturnInput {
  expectedVersion: number;
  returnedAt: string;
  reference?: string | null;
  reason: string;
  proofReceipt: string;
}

/**
 * D-84: the bank sent a vendor payment back. Finance raises it on the PAID run with the bank's proof,
 * a second person confirms it, and the run is due again: same amount, a new UTR. A reversal would
 * take the money from the vendor a second time, so it is refused while a return waits.
 */
export class SettlementReturns {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'settlementRepository' | 'runInTransaction' | 'auditService' | 'mediaFiles'
    >,
  ) {}

  private get repo() {
    return this.deps.settlementRepository;
  }

  async list(q: Page & { status?: string; vendorId?: string; runId?: string }) {
    const p = pageOf(
      await this.repo.returns(
        {
          status: q.status === undefined ? undefined : [q.status],
          vendorId: q.vendorId,
          runId: q.runId,
        },
        q,
      ),
      q.limit,
    );
    return { ...p, items: p.items.map((r) => ({ ...r, proofKey: undefined })) };
  }

  async get(id: string) {
    const r = found(await this.repo.paymentReturn(id), 'Returned payment');
    const [run, payment, history] = await Promise.all([
      this.repo.run(r.runId),
      this.repo.payment(r.paymentId),
      this.deps.auditService.history(id),
    ]);
    return {
      ...this.view(r),
      runNo: run?.runNo ?? null,
      utr: payment?.utr ?? null,
      paidAt: payment?.paidAt ?? null,
      last4: payment?.last4 ?? null,
      history,
    };
  }

  async file(id: string) {
    const r = found(await this.repo.paymentReturn(id), 'Returned payment');
    return { name: r.returnNo, ...(await this.deps.mediaFiles.read(r.proofKey)) };
  }

  async raise(c: Caller, runId: string, input: ReturnInput) {
    const returnedAt = new Date(input.returnedAt);
    if (returnedAt.getTime() > Date.now() + 60_000)
      throw new ValidationError([{ path: 'returnedAt', message: 'must not be in the future' }]);
    const proof = this.deps.mediaFiles.verify(
      input.proofReceipt,
      c.userId,
      'proofReceipt',
      'vendor_document',
    );
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const locked = (await this.repo.lock(tx, 'run', runId))
          ? await this.repo.run(runId, tx)
          : null;
        const run = inStatus(atVersion(locked, input.expectedVersion, 'Settlement run'), ['PAID']);
        const payment = found((await this.repo.payments(runId, tx)).at(-1) ?? null, 'Payment');
        if (returnedAt < payment.paidAt)
          throw new ValidationError([
            { path: 'returnedAt', message: 'must not be before the payment' },
          ]);
        const row = await this.repo.createReturn(tx, {
          returnNo: await this.repo.nextNo(tx, 'PRT'),
          paymentId: payment.id,
          runId,
          vendorId: run.vendorId,
          amountPaise: payment.amountPaise,
          returnedAt,
          reference: input.reference ?? null,
          reason: input.reason,
          proofKey: proof.key,
          raisedBy: c.userId,
        });
        await this.deps.auditService.record(tx, actorOf(c), {
          action: 'payment_return.raise',
          targetType: 'payment_return',
          targetId: row.id,
          after: { runNo: run.runNo, utr: payment.utr, amountPaise: payment.amountPaise },
          reason: input.reason,
        });
        return this.view(row);
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('RETURN_EXISTS', 'This payment is already reported as returned');
      throw err;
    }
  }

  /** The money is back: the run is APPROVED again and is paid once more under a new UTR. */
  approve(c: Caller, id: string, input: Decide) {
    return this.decide(c, id, input, 'APPROVED', async (tx, r) => {
      if (r.raisedBy === c.userId)
        throw samePerson('Someone other than the person who reported it must confirm it');
      const run = inStatus(
        found(
          (await this.repo.lock(tx, 'run', r.runId)) ? await this.repo.run(r.runId, tx) : null,
          'Settlement run',
        ),
        ['PAID'],
      );
      await this.repo.updateRun(tx, run.id, { status: 'APPROVED', paidAt: null });
      await this.repo.unsettle(tx, run.id);
      await this.deps.auditService.record(tx, actorOf(c), {
        action: 'run.payment_returned',
        targetType: 'run',
        targetId: run.id,
        before: { status: 'PAID' },
        after: { status: 'APPROVED', returnNo: r.returnNo },
        reason: r.reason,
      });
      await emitVendorEvent(
        tx,
        'vendor.notice.v1',
        {
          vendorId: r.vendorId,
          kind: 'payout_returned',
          permission: 'vendor_finance.view',
          ref: run.id,
          key: `payout-returned:${r.id}`,
          vars: {
            title: 'A payout came back from your bank',
            body: `The bank returned ₹${inr(r.amountPaise)} (${run.runNo}). Check your payout account; FarmX pays it again.`,
            link: '/settlements',
            high: 1,
          },
        },
        r.id,
      );
    });
  }

  reject(c: Caller, id: string, input: Decide) {
    return this.decide(c, id, input, 'REJECTED', () => Promise.resolve());
  }

  private decide(
    c: Caller,
    id: string,
    input: Decide,
    status: 'APPROVED' | 'REJECTED',
    effect: (tx: Tx, r: PaymentReturnRow) => Promise<void>,
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const locked = (await this.repo.lock(tx, 'paymentReturn', id))
        ? await this.repo.paymentReturn(id, tx)
        : null;
      const r = inStatus(atVersion(locked, input.expectedVersion, 'Returned payment'), ['PENDING']);
      await effect(tx, r);
      const row = await this.repo.updateReturn(tx, id, {
        status,
        decidedBy: c.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      });
      await this.deps.auditService.record(tx, actorOf(c), {
        action: `payment_return.${status.toLowerCase()}`,
        targetType: 'payment_return',
        targetId: id,
        before: { status: r.status },
        after: { status },
        reason: input.note ?? null,
      });
      return this.view(row);
    });
  }

  private view(r: PaymentReturnRow) {
    return { ...plain(r), proofKey: undefined };
  }
}
