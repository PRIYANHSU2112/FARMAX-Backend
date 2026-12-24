import { ValidationError } from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { FileContent, StoredFile } from '../../adapters/media.js';
import type { Caller } from '../../middleware/guards.js';
import { fromDateColumn, fyLabel, istDay, toDateColumn } from '../../shared/clock.js';
import {
  actorOf,
  atVersion,
  conflict,
  found,
  inStatus,
  omit,
  pageOf,
  plain,
  samePerson,
  takeNumbers,
} from '../../shared/helpers.js';
import { type BillChoice, OPEN_ACCOUNT, type OpenItem } from '../documents/index.js';
import type { Fact, Leg } from '../ledger/index.js';
import type { PaymentPatch, PaymentQuery, PaymentRow } from './payments.repository.js';

export interface PaymentInput {
  partyId: string;
  bills: BillChoice[];
  note?: string | null;
}
export interface Decide {
  expectedVersion: number;
  note?: string | null;
}
export interface PaidInput {
  expectedVersion: number;
  paidOn: string;
  utr: string;
  /** Left out = the bank account of the chart. */
  accountId?: string | null;
  proofReceipt?: string | null;
}
export interface ReturnedInput {
  expectedVersion: number;
  returnedOn: string;
  reason: string;
  proofReceipt: string;
}

export const PAYMENT_STATUSES = [
  'PENDING_APPROVAL',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
  'PAID',
  'RETURN_REPORTED',
  'RETURNED',
] as const;

const billsOf = (p: Pick<PaymentRow, 'bills'>) => p.bills as unknown as OpenItem[];

/** What these items take off each account; an item that is owed to us adds to it. */
export const itemLegs = (items: readonly OpenItem[], partyId: string, sign: 1 | -1 = 1): Leg[] => {
  const sums = new Map<string, number>();
  for (const i of items) {
    const account = OPEN_ACCOUNT[i.type] ?? 'EXPENSE_PAYABLE';
    sums.set(account, (sums.get(account) ?? 0) + sign * i.paise);
  }
  return [...sums].map(([account, dr]) => ({ account, dr, partyId }));
};

/**
 * Payments made by hand: PENDING_APPROVAL → APPROVED → PAID → RETURN_REPORTED → RETURNED. The bills
 * are taken when the payment is made, so nobody pays them twice; rejected, cancelled or returned they
 * are open again. Maker, approver and payer: the approver is never one of the other two (Super Admin
 * included); a return is reported and confirmed by two people.
 */
export class PaymentsService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'paymentsRepository'
      | 'documentsRepository'
      | 'documentsService'
      | 'ledgerRepository'
      | 'ledgerService'
      | 'ledgerPosting'
      | 'mediaFiles'
      | 'runInTransaction'
      | 'auditRepository'
    >,
  ) {}

  private get repo() {
    return this.deps.paymentsRepository;
  }

  async list(q: PaymentQuery) {
    const page = pageOf(await this.repo.list(q), q.limit);
    const parties = await this.deps.ledgerRepository.parties(undefined, [
      ...new Set(page.items.map((p) => p.partyId)),
    ]);
    const names = new Map(parties.map((p) => [p.id, p.name]));
    return {
      ...page,
      items: page.items.map((p) => ({
        ...omit(p, 'proof', 'returnProof', 'bills'),
        partyName: names.get(p.partyId) ?? null,
        bills: billsOf(p).length,
      })),
    };
  }

  async get(id: string) {
    const p = found(await this.repo.get(id), 'Payment');
    const [parties, accounts, history] = await Promise.all([
      this.deps.ledgerRepository.parties(undefined, [p.partyId]),
      p.accountId === null ? [] : this.deps.ledgerRepository.accounts(undefined, [p.accountId]),
      this.deps.auditRepository.history(id),
    ]);
    return {
      ...plain(omit(p, 'proof', 'returnProof', 'bills')),
      partyName: parties[0]?.name ?? null,
      accountName: accounts[0]?.name ?? null,
      proofs: [
        ...(p.proof === null ? [] : [{ which: 'payment' as const }]),
        ...(p.returnProof === null ? [] : [{ which: 'return' as const }]),
      ],
      bills: billsOf(p).map(({ paise, ...b }) => ({ ...b, amountPaise: paise })),
      history,
    };
  }

  async create(c: Caller, input: PaymentInput) {
    const id = await this.deps.runInTransaction(async (tx) => {
      const bills = await this.deps.documentsService.chosen(tx, input.partyId, input.bills);
      const amount = bills.reduce((n, b) => n + b.paise, 0);
      if (amount <= 0)
        throw new ValidationError([
          {
            path: 'bills',
            message: 'They owe us as much as we owe them: there is nothing to pay',
          },
        ]);
      await this.deps.documentsService.settle(tx, bills, 1);
      const fy = fyLabel(istDay());
      const row = await this.repo.create(tx, {
        paymentNo: `PV-${fy}-${String(await takeNumbers(tx, 'PV', fy)).padStart(4, '0')}`,
        partyId: input.partyId,
        bills,
        amountPaise: BigInt(amount),
        note: input.note ?? null,
        makerId: c.userId,
      });
      await this.audit(tx, c, 'payment.create', row.id, { bills, amountPaise: amount }, input.note);
      return row.id;
    });
    return this.get(id);
  }

  approve(c: Caller, id: string, input: Decide) {
    return this.move(c, id, input, ['PENDING_APPROVAL'], 'payment.approve', (_tx, p) => {
      if (p.makerId === c.userId) throw samePerson('Someone other than the maker must approve');
      return Promise.resolve({
        status: 'APPROVED',
        decidedBy: c.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      });
    });
  }

  reject(c: Caller, id: string, input: Decide) {
    return this.move(c, id, input, ['PENDING_APPROVAL'], 'payment.reject', async (tx, p) => {
      if (p.makerId === c.userId) throw samePerson('This is your own payment: cancel it instead');
      await this.deps.documentsService.settle(tx, billsOf(p), -1);
      return {
        status: 'REJECTED',
        decidedBy: c.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      };
    });
  }

  /** Before approval only by its maker; an approved one that was not made after all by anybody. */
  cancel(c: Caller, id: string, input: Decide) {
    return this.move(
      c,
      id,
      input,
      ['PENDING_APPROVAL', 'APPROVED'],
      'payment.cancel',
      async (tx, p) => {
        if (p.status === 'PENDING_APPROVAL' && p.makerId !== c.userId)
          throw conflict(
            'NOT_MAKER',
            'Only the person who made this payment can cancel it; an approver can reject it',
          );
        await this.deps.documentsService.settle(tx, billsOf(p), -1);
        return { status: 'CANCELLED', decisionNote: input.note ?? null };
      },
    );
  }

  /** The money left: with the UTR, by someone other than the approver. */
  async paid(c: Caller, id: string, input: PaidInput) {
    if (input.paidOn > istDay())
      throw new ValidationError([{ path: 'paidOn', message: 'The day cannot be in the future' }]);
    const proof = input.proofReceipt == null ? null : this.proof(c, input.proofReceipt);
    try {
      return await this.move(c, id, input, ['APPROVED'], 'payment.paid', async (tx, p) => {
        if (p.decidedBy === c.userId)
          throw samePerson('Someone other than the approver must enter the bank transfer');
        return {
          status: 'PAID',
          accountId: await this.deps.ledgerService.moneyAccount(tx, input.accountId),
          paidOn: toDateColumn(input.paidOn),
          utr: input.utr.toUpperCase(),
          proof,
          paidBy: c.userId,
        };
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      throw conflict('UTR_USED', 'This UTR is on another payment already');
    }
  }

  /** The bank sent it back. The books follow when a second person confirms it. */
  reportReturn(c: Caller, id: string, input: ReturnedInput) {
    const proof = this.proof(c, input.proofReceipt);
    return this.move(c, id, input, ['PAID'], 'payment.return_report', (_tx, p) => {
      if (input.returnedOn > istDay() || input.returnedOn < this.paidDay(p))
        throw new ValidationError([
          { path: 'returnedOn', message: 'Choose a day from the payment up to today' },
        ]);
      return Promise.resolve({
        status: 'RETURN_REPORTED',
        returnedOn: toDateColumn(input.returnedOn),
        returnReason: input.reason,
        returnProof: proof,
        returnReportedBy: c.userId,
      });
    });
  }

  confirmReturn(c: Caller, id: string, input: Decide) {
    return this.move(c, id, input, ['RETURN_REPORTED'], 'payment.return_confirm', async (tx, p) => {
      if (p.returnReportedBy === c.userId)
        throw samePerson('Someone other than the person who reported it must confirm');
      // The bills are open again: a new payment with a new UTR pays them.
      await this.deps.documentsService.settle(tx, billsOf(p), -1);
      return { status: 'RETURNED', returnDecidedBy: c.userId };
    });
  }

  rejectReturn(c: Caller, id: string, input: Decide) {
    return this.move(c, id, input, ['RETURN_REPORTED'], 'payment.return_reject', (_tx, p) => {
      if (p.returnReportedBy === c.userId)
        throw samePerson('Someone other than the person who reported it must decide');
      return Promise.resolve({
        status: 'PAID',
        returnedOn: null,
        returnReason: null,
        returnProof: null,
        returnReportedBy: null,
      });
    });
  }

  /** The transfer or its return on paper. It can show a full account number: never for the CA. */
  async file(c: Caller, id: string, which: 'payment' | 'return'): Promise<FileContent> {
    const p = found(await this.repo.get(id), 'Payment');
    const file = (which === 'payment' ? p.proof : p.returnProof) as unknown as StoredFile | null;
    const content = await this.deps.mediaFiles.read(found(file, 'Proof'));
    await this.deps.runInTransaction((tx) =>
      this.audit(tx, c, 'payment.file_opened', id, { which }, null),
    );
    return content;
  }

  /** Posts every payment again (Rebuild cleared the books; the payments themselves stay). */
  async repost(tx: Tx): Promise<number> {
    const rows = await this.repo.paid(tx);
    const names = new Map(
      (await this.deps.ledgerRepository.parties(tx, [...new Set(rows.map((p) => p.partyId))])).map(
        (p) => [p.id, p.name],
      ),
    );
    const facts = rows.flatMap((p) => this.factsOf(p, names.get(p.partyId) ?? 'a supplier'));
    return (await this.deps.ledgerPosting.post(tx, facts)).size;
  }

  // ── shared ──

  private async move(
    c: Caller,
    id: string,
    input: Decide,
    from: readonly string[],
    action: string,
    work: (tx: Tx, p: PaymentRow) => Promise<PaymentPatch>,
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const p = inStatus(
        atVersion(await this.repo.lock(tx, id), input.expectedVersion, 'Payment'),
        from,
      );
      const row = await this.repo.update(tx, id, await work(tx, p));
      await this.book(tx, row);
      await this.audit(tx, c, action, id, omit(row, 'proof', 'returnProof'), input.note);
    });
    return this.get(id);
  }

  /** The entries of a payment and its line in the register, once the money moved. */
  private async book(tx: Tx, p: PaymentRow): Promise<void> {
    if (p.paidOn === null) return;
    const [party] = await this.deps.ledgerRepository.parties(tx, [p.partyId]);
    await this.deps.ledgerPosting.post(tx, this.factsOf(p, party?.name ?? 'a supplier'));
    await this.deps.documentsRepository.put(tx, {
      type: 'PAYOUT',
      refId: p.id,
      docNo: p.paymentNo,
      docDate: this.paidDay(p),
      status: p.status === 'RETURNED' ? 'RETURNED' : 'PAID',
      partyId: p.partyId,
      partyName: party?.name ?? null,
      section: 'BILLS',
      taxablePaise: Number(p.amountPaise),
      totalPaise: Number(p.amountPaise),
      lines: billsOf(p).map((b) => ({
        description: `${b.docNo}${b.reference === null ? '' : ` (${b.reference})`}`,
        taxablePaise: b.paise,
        totalPaise: b.paise,
      })),
      reference: p.utr,
      meta: { keys: p.status === 'RETURNED' ? [`payret:${p.id}`] : [] },
      postKey: `pay:${p.id}`,
    });
  }

  private factsOf(p: PaymentRow, name: string): Fact[] {
    const fact = (key: string, date: string, text: string, sign: 1 | -1): Fact => ({
      key: `${key}:${p.id}`,
      type: 'PAYMENT',
      no: p.paymentNo,
      date,
      text: `${text} ${name}, ${p.paymentNo}, UTR ${p.utr ?? '–'}`,
      legs: [
        ...itemLegs(billsOf(p), p.partyId, sign),
        { account: p.accountId ?? 'BANK', cr: sign * Number(p.amountPaise) },
      ],
      by: p.paidBy,
    });
    return [
      fact('pay', this.paidDay(p), 'Paid to', 1),
      ...(p.status === 'RETURNED' && p.returnedOn !== null
        ? [fact('payret', fromDateColumn(p.returnedOn), 'Returned by the bank: payment to', -1)]
        : []),
    ];
  }

  private paidDay(p: PaymentRow): string {
    if (p.paidOn === null) throw new Error(`payment ${p.id} was never made`);
    return fromDateColumn(p.paidOn);
  }

  private proof(c: Caller, receipt: string): StoredFile {
    return this.deps.mediaFiles.verify(receipt, c.userId, 'proofReceipt', 'bank_proof');
  }

  private audit(
    tx: Tx,
    c: Caller,
    action: string,
    id: string,
    after: object,
    reason: string | null | undefined,
  ) {
    return this.deps.auditRepository.record(tx, actorOf(c), {
      action,
      targetType: 'bill_payment',
      targetId: id,
      after,
      reason: reason ?? null,
    });
  }
}
