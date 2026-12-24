import { isSuperAdmin } from '@farmx/common/auth';
import { AppError, ForbiddenError, ValidationError } from '@farmx/common/errors';
import { type Tx, advisoryXactLock, isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { TdsRule } from '../../adapters/accounting-client.js';
import { istAt, istDay, toDateColumn } from '../../adapters/clock.js';
import { emitVendorEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { SYSTEM_ACTOR } from '../audit/index.js';
import { fyStart, tdsOn } from './settlement.pricing.js';
import type { Page, ReversalRow, RunRow } from './settlement.repository.js';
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

export interface Decide {
  expectedVersion: number;
  note?: string | null;
}
const PENDING = ['PENDING_APPROVAL', 'PENDING_DUAL'] as const;
const sum = <T>(rows: readonly T[], of: (row: T) => bigint) => rows.reduce((s, r) => s + of(r), 0n);

/** D-84: what a run pays: goods and their GST, less the GST that waits for an invoice, fees and TDS. */
export const netOf = (
  r: Pick<
    RunRow,
    'grossPaise' | 'gstPaise' | 'gstHeldPaise' | 'gstReleasedPaise' | 'deductionsPaise' | 'tdsPaise'
  >,
): bigint =>
  r.grossPaise + r.gstPaise - r.gstHeldPaise + r.gstReleasedPaise - r.deductionsPaise - r.tdsPaise;

/**
 * Daily settlement runs, one per vendor × IST day: payables due by the cut-off (goods delivered, D-84) minus approved
 * deductions. The GST part is paid only for goods whose invoice matched (or matched since they were
 * paid). DRAFT (a re-generate tops a DRAFT up) → PENDING_APPROVAL → (PENDING_DUAL at or above
 * the dual-control amount: a Super Admin) → APPROVED → PAID (manual transfer + UTR); ON_HOLD ⇄;
 * REJECTED gives payables and deductions back to the next run. Submitter ≠ approver ≠ dual
 * approver ≠ payer, for a Super Admin too (D-84: no one approves their own payout); nothing is
 * approved or paid while a bank change of the vendor waits for its check. Reversals of a paid run
 * (Super Admin, ≠ raiser) become a deduction.
 */
export class SettlementRuns {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'settlementRepository'
      | 'runInTransaction'
      | 'auditService'
      | 'accountingClient'
      | 'mediaFiles'
      | 'config'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.settlementRepository;
  }

  async list(q: Page & { vendorId?: string; status?: string; from?: string; to?: string }) {
    const rows = await this.repo.runs(
      {
        vendorId: q.vendorId,
        status: q.status === undefined ? undefined : [q.status],
        from: q.from === undefined ? undefined : toDateColumn(q.from),
        to: q.to === undefined ? undefined : toDateColumn(q.to),
      },
      q,
    );
    return pageOf(rows, q.limit);
  }

  async get(id: string) {
    const r = found(await this.repo.run(id), 'Settlement run');
    const [payments, returns] = await Promise.all([
      this.repo.payments(id),
      this.repo.returns({ runId: id }, { limit: 50 }),
    ]);
    return {
      ...plain(r),
      payments: payments.map((p) => {
        const back = returns.find((x) => x.paymentId === p.id && x.status !== 'REJECTED');
        return {
          ...plain(p),
          proofKey: undefined,
          hasProof: p.proofKey !== null,
          returnNo: back?.returnNo ?? null,
          returnStatus: back?.status ?? null,
        };
      }),
      history: await this.deps.auditService.history(id),
    };
  }

  /** The payment advice kept with a payment. */
  async paymentProof(id: string) {
    const p = found(await this.repo.payment(id), 'Payment');
    return {
      name: `payment-${p.utr}`,
      ...(await this.deps.mediaFiles.read(found(p.proofKey, 'File'))),
    };
  }

  /** The daily job at the cut-off: every vendor with something due. */
  generateDue() {
    return this.generate(null, {});
  }

  /** Builds (or tops up the DRAFT of) the run of each vendor for an IST day. */
  async generate(c: Caller | null, input: { day?: string; vendorId?: string }) {
    const today = istDay();
    const day = input.day ?? today;
    if (day > today)
      throw new ValidationError([{ path: 'day', message: 'must not be in the future' }]);
    const cutoff = istAt(day, this.deps.config.SETTLEMENT_CUTOFF_IST);
    const tds = await this.deps.accountingClient.tds(day);
    const vendors =
      input.vendorId === undefined ? await this.repo.vendorsDue(cutoff) : [input.vendorId];
    const runs: ReturnType<typeof plain<RunRow>>[] = [];
    const skipped: { vendorId: string; reason: string }[] = [];
    for (const vendorId of vendors) {
      const r = await this.generateOne(c, vendorId, day, cutoff, tds);
      if ('run' in r) runs.push(plain(r.run));
      else skipped.push({ vendorId, reason: r.reason });
    }
    return { day, cutoff: cutoff.toISOString(), runs, skipped };
  }

  private generateOne(
    c: Caller | null,
    vendorId: string,
    day: string,
    cutoff: Date,
    rule: TdsRule | null,
  ): Promise<{ run: RunRow } | { reason: string }> {
    return this.deps.runInTransaction(async (tx) => {
      // Job + manual generate of the same vendor-day queue here (unique vendorId+runDate backs it).
      await advisoryXactLock(tx, `vendor-run:${vendorId}:${day}`);
      // An invoice check of this vendor and a run never interleave: the GST it releases goes with its
      // goods or on its own, never both.
      await advisoryXactLock(tx, `vendor-invoice:${vendorId}`);
      const runDate = toDateColumn(day);
      const found = await this.repo.runOf(tx, vendorId, runDate);
      // Re-read under the row lock: a submit may have moved it since.
      const existing = found === null ? null : await this.lockRun(tx, found.id);
      if (existing !== null && existing.status !== 'DRAFT')
        return { reason: `RUN_${existing.status}` };
      const due = await this.repo.lockDue(tx, vendorId, cutoff);
      if (due.payables.length === 0 && due.gst.length === 0 && due.deductions.length === 0)
        return existing === null ? { reason: 'NOTHING_DUE' } : { run: existing };
      const value = (p: { amountPaise: bigint; gstPaise: bigint }) => p.amountPaise - p.gstPaise;
      // TDS: as fixed when the goods left, else on what this payment adds to the year's purchases.
      const untaxed = sum(
        due.payables.filter((p) => p.tdsPaise === null),
        value,
      );
      const tds =
        (existing?.tdsPaise ?? 0n) +
        sum(due.payables, (p) => p.tdsPaise ?? 0n) +
        (rule === null || untaxed === 0n
          ? 0n
          : tdsOn(
              await this.repo.purchased(tx, vendorId, toDateColumn(fyStart(day)), runDate),
              untaxed,
              rule,
            ));
      const parts = {
        payableCount: (existing?.payableCount ?? 0) + due.payables.length,
        deductionCount: (existing?.deductionCount ?? 0) + due.deductions.length,
        grossPaise: (existing?.grossPaise ?? 0n) + sum(due.payables, value),
        gstPaise: (existing?.gstPaise ?? 0n) + sum(due.payables, (p) => p.gstPaise),
        gstHeldPaise:
          (existing?.gstHeldPaise ?? 0n) + sum(due.payables, (p) => (p.held ? p.gstPaise : 0n)),
        gstReleasedPaise: (existing?.gstReleasedPaise ?? 0n) + sum(due.gst, (p) => p.gstPaise),
        deductionsPaise:
          (existing?.deductionsPaise ?? 0n) + sum(due.deductions, (d) => d.amountPaise),
        tdsPaise: tds > 0n ? tds : 0n,
      };
      const totals = { ...parts, netPaise: netOf(parts) };
      // shortcut: deductions above the payables wait (no partial deduction); they apply once payables cover them.
      if (totals.netPaise <= 0n)
        return existing === null ? { reason: 'NET_NOT_POSITIVE' } : { run: existing };
      const run =
        existing === null
          ? await this.repo.createRun(tx, {
              runNo: await this.repo.nextNo(tx, 'SET'),
              vendorId,
              runDate,
              generatedBy: c?.userId ?? null,
              ...totals,
            })
          : await this.repo.updateRun(tx, existing.id, totals);
      await this.repo.claim(tx, run.id, due);
      await this.deps.auditService.record(tx, c === null ? SYSTEM_ACTOR : actorOf(c), {
        action: existing === null ? 'run.generate' : 'run.top_up',
        targetType: 'run',
        targetId: run.id,
        after: {
          ...totals,
          payables: due.payables.length,
          releasedGst: due.gst.length,
          deductions: due.deductions.length,
          cutoff: cutoff.toISOString(),
        },
      });
      return { run };
    });
  }

  submit(c: Caller, id: string, input: Decide) {
    return this.move(c, id, input, ['DRAFT'], 'run.submit', () => ({
      status: 'PENDING_APPROVAL',
      submittedBy: c.userId,
      submittedAt: new Date(),
    }));
  }

  /**
   * PENDING_APPROVAL → APPROVED, or → PENDING_DUAL at or above the dual-control amount; PENDING_DUAL
   * → APPROVED needs a Super Admin (`settlements.reverse`). Every approver differs from the others.
   */
  async approve(c: Caller, id: string, input: Decide) {
    const superAdmin = await c.has('settlements.reverse');
    return this.move(c, id, input, PENDING, 'run.approve', async (r, tx) => {
      if ([r.submittedBy, r.generatedBy, r.approvedBy].includes(c.userId))
        throw samePerson('Someone who did not prepare or approve this run must approve it');
      await this.bankChecked(tx, r.vendorId);
      const now = new Date();
      if (r.status === 'PENDING_DUAL') {
        if (!superAdmin)
          throw new ForbiddenError('A Super Admin gives the second approval', {
            details: { reason: 'DUAL_CONTROL' },
          });
        return { status: 'APPROVED', dualBy: c.userId, dualAt: now };
      }
      const dual = r.netPaise >= BigInt(this.deps.config.SETTLEMENT_DUAL_CONTROL_PAISE);
      return {
        status: dual ? 'PENDING_DUAL' : 'APPROVED',
        approvedBy: c.userId,
        approvedAt: now,
        decisionNote: input.note ?? null,
      };
    });
  }

  /** The same decision on many runs at once; each one succeeds or fails on its own. */
  async approveMany(c: Caller, input: { ids: readonly string[]; note?: string | null }) {
    const results: {
      id: string;
      runNo: string | null;
      status: string | null;
      ok: boolean;
      problem: string | null;
    }[] = [];
    for (const id of input.ids) {
      const r = await this.repo.run(id);
      try {
        const run = found(r, 'Settlement run');
        const done = await this.approve(c, id, { expectedVersion: run.version, note: input.note });
        results.push({ id, runNo: run.runNo, status: done.status, ok: true, problem: null });
      } catch (err) {
        if (!(err instanceof AppError) || err.statusCode >= 500) throw err;
        results.push({
          id,
          runNo: r?.runNo ?? null,
          status: r?.status ?? null,
          ok: false,
          problem: err.message,
        });
      }
    }
    return { approved: results.filter((x) => x.ok).length, results };
  }

  /** DRAFT / pending → REJECTED: payables back to ACCRUED and deductions back to APPROVED for the next run. */
  reject(c: Caller, id: string, input: Decide & { note: string }) {
    return this.move(c, id, input, ['DRAFT', ...PENDING], 'run.reject', async (r, tx) => {
      if (r.submittedBy === c.userId && !isSuperAdmin(c))
        throw samePerson('Someone other than the submitter must reject');
      await this.repo.unclaim(tx, id);
      return {
        status: 'REJECTED',
        rejectedBy: c.userId,
        rejectedAt: new Date(),
        rejectReason: input.note,
      };
    });
  }

  hold(c: Caller, id: string, input: Decide & { note: string }) {
    return this.move(c, id, input, [...PENDING, 'APPROVED'], 'run.hold', (r) => ({
      status: 'ON_HOLD',
      prevStatus: r.status,
      holdReason: input.note,
    }));
  }

  release(c: Caller, id: string, input: Decide & { note: string }) {
    return this.move(c, id, input, ['ON_HOLD'], 'run.release', (r) => ({
      status: r.prevStatus ?? 'PENDING_APPROVAL',
      prevStatus: null,
      holdReason: null,
    }));
  }

  /**
   * APPROVED → PAID against the bank UTR (unique); the payer approved nothing on this run. After the
   * bank returned a payment the run is paid again, under a new UTR.
   */
  async markPaid(
    c: Caller,
    id: string,
    input: { expectedVersion: number; utr: string; paidAt: string; proofReceipt?: string | null },
  ) {
    const paidAt = new Date(input.paidAt);
    if (paidAt.getTime() > Date.now() + 60_000)
      throw new ValidationError([{ path: 'paidAt', message: 'must not be in the future' }]);
    const proof = input.proofReceipt
      ? this.deps.mediaFiles.verify(input.proofReceipt, c.userId, 'proofReceipt', 'vendor_document')
      : null;
    try {
      return await this.move(c, id, input, ['APPROVED'], 'run.paid', async (r, tx) => {
        if ([r.approvedBy, r.dualBy].includes(c.userId))
          throw samePerson('Someone who did not approve this run must record the payment');
        // Money sent before the change was asked for went to the checked account: it is recorded.
        await this.bankChecked(tx, r.vendorId, paidAt);
        const payee = await this.repo.payee(r.vendorId, tx);
        if (payee === null)
          throw conflict('NO_BANK_ACCOUNT', 'This vendor has no checked bank account yet');
        const attempt = (await this.repo.payments(id, tx)).length + 1;
        const utr = input.utr.toUpperCase();
        await this.repo.insertPayment(tx, {
          runId: id,
          attempt,
          vendorId: r.vendorId,
          utr,
          paidAt,
          amountPaise: r.netPaise,
          last4: payee.last4,
          proofKey: proof?.key ?? null,
          payerId: c.userId,
        });
        await this.repo.settle(tx, id);
        await emitVendorEvent(
          tx,
          'vendor.notice.v1',
          {
            vendorId: r.vendorId,
            kind: 'payout_paid',
            permission: 'vendor_finance.view',
            ref: id,
            key: `payout-paid:${id}:${String(attempt)}`,
            vars: {
              title: `Payout of ₹${inr(r.netPaise)} sent`,
              body: `${r.runNo}, to your account ending ${payee.last4}, UTR ${utr}.`,
              link: '/settlements',
              high: 0,
            },
          },
          id,
        );
        return { status: 'PAID', paidAt };
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('UTR_USED', 'This UTR is already recorded against a payment');
      throw err;
    }
  }

  // ── reversals ──

  async reversals(q: Page & { status?: string; runId?: string }) {
    return pageOf(
      await this.repo.reversals(
        { status: q.status === undefined ? undefined : [q.status], runId: q.runId },
        q,
      ),
      q.limit,
    );
  }

  async reversal(id: string) {
    const r = found(await this.repo.reversal(id), 'Reversal');
    return { ...plain(r), history: await this.deps.auditService.history(id) };
  }

  /** Raise taking money back from a PAID run (never more than was paid, pending ones included). */
  async raiseReversal(c: Caller, input: { runId: string; amountPaise: number; reason: string }) {
    return this.deps.runInTransaction(async (tx) => {
      const run = inStatus(found(await this.lockRun(tx, input.runId), 'Settlement run'), ['PAID']);
      if ((await this.repo.returnsOf([run.id], 'PENDING', tx)).length > 0)
        throw conflict(
          'RETURN_PENDING',
          'A returned payment of this run waits for its check first',
        );
      const left = run.netPaise - (await this.repo.reversedOf(tx, run.id));
      const amount = BigInt(input.amountPaise);
      if (amount > left)
        throw conflict('OVER_REVERSAL', 'More than is left to reverse on this run', {
          leftPaise: Number(left),
        });
      const row = await this.repo.createReversal(tx, {
        revNo: await this.repo.nextNo(tx, 'REV'),
        runId: run.id,
        vendorId: run.vendorId,
        amountPaise: amount,
        reason: input.reason,
        raisedBy: c.userId,
      });
      await this.deps.auditService.record(tx, actorOf(c), {
        action: 'reversal.raise',
        targetType: 'reversal',
        targetId: row.id,
        after: plain(row),
        reason: input.reason,
      });
      return plain(row);
    });
  }

  /** Super Admin (≠ raiser): the reversal becomes an APPROVED deduction netted in the next run. */
  async approveReversal(c: Caller, id: string, input: Decide) {
    return this.decideReversal(c, id, input, async (r, tx) => {
      if (r.raisedBy === c.userId)
        throw samePerson('Someone other than the raiser must approve a reversal');
      const ded = await this.repo.createDeduction(tx, {
        dedNo: await this.repo.nextNo(tx, 'DED'),
        vendorId: r.vendorId,
        kind: 'REVERSAL',
        sourceRef: r.id,
        sourceNo: r.revNo,
        amountPaise: r.amountPaise,
        reason: r.reason,
        status: 'APPROVED',
        makerId: r.raisedBy,
        decidedBy: c.userId,
        decidedAt: new Date(),
      });
      return { status: 'APPROVED', deductionId: ded.id };
    });
  }

  rejectReversal(c: Caller, id: string, input: Decide) {
    return this.decideReversal(c, id, input, () => Promise.resolve({ status: 'REJECTED' }));
  }

  private decideReversal(
    c: Caller,
    id: string,
    input: Decide,
    change: (r: ReversalRow, tx: Tx) => Promise<object>,
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const lockedRow = (await this.repo.lock(tx, 'reversal', id))
        ? await this.repo.reversal(id, tx)
        : null;
      const r = inStatus(atVersion(lockedRow, input.expectedVersion, 'Reversal'), [
        'PENDING_APPROVAL',
      ]);
      if (r.raisedBy === c.userId && !isSuperAdmin(c))
        throw samePerson('Someone other than the raiser must decide');
      const row = await this.repo.updateReversal(tx, id, {
        ...(await change(r, tx)),
        decidedBy: c.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      });
      await this.deps.auditService.record(tx, actorOf(c), {
        action: `reversal.${row.status.toLowerCase()}`,
        targetType: 'reversal',
        targetId: id,
        before: { status: r.status },
        after: { status: row.status, deductionId: row.deductionId },
        reason: input.note ?? null,
      });
      return plain(row);
    });
  }

  /** No payout is approved or paid while a new bank account of the vendor waits for its check. */
  private async bankChecked(tx: Tx, vendorId: string, paidAt?: Date): Promise<void> {
    const change = await this.repo.lastPayeeChange(vendorId, 'PENDING', tx);
    if (change === null || (paidAt !== undefined && paidAt < change.createdAt)) return;
    throw conflict(
      'BANK_CHANGE_PENDING',
      'A bank account change of this vendor waits for its check; decide it first',
      { changeId: change.id },
    );
  }

  private move(
    c: Caller,
    id: string,
    input: Decide,
    from: readonly string[],
    action: string,
    change: (r: RunRow, tx: Tx) => object | Promise<object>,
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const r = inStatus(
        atVersion(await this.lockRun(tx, id), input.expectedVersion, 'Settlement run'),
        from,
      );
      const row = await this.repo.updateRun(tx, id, await change(r, tx));
      await this.deps.auditService.record(tx, actorOf(c), {
        action,
        targetType: 'run',
        targetId: id,
        before: { status: r.status },
        after: { status: row.status, netPaise: row.netPaise },
        reason: input.note ?? null,
      });
      return plain(row);
    });
  }

  private async lockRun(tx: Tx, id: string) {
    return (await this.repo.lock(tx, 'run', id)) ? this.repo.run(id, tx) : null;
  }
}
