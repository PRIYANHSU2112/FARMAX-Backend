import { MANAGING_DIRECTOR_ROLE } from '@farmx/common/auth';
import { ForbiddenError, NotFoundError } from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { firstOfNext, fromDateColumn, istDay, monthOf, toDateColumn } from '../../shared/clock.js';
import type { VoucherRow } from '../vouchers/index.js';
import {
  actorOf,
  atVersion,
  conflict,
  found,
  inStatus,
  omit,
  pageOf,
  samePerson,
} from '../../shared/helpers.js';
import type { ReopenQuery } from './books.repository.js';

export interface SettingsPatch {
  expectedVersion: number;
  booksStartDate: string | null;
  reason: string;
}
export interface Decide {
  expectedVersion: number;
  note?: string | null;
}

/** Settings, Rebuild of the test books, and the lock on finished months. */
export class BooksService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'booksRepository'
      | 'ledgerRepository'
      | 'ledgerService'
      | 'vouchersRepository'
      | 'vouchersService'
      | 'openingService'
      | 'paymentsService'
      | 'runInTransaction'
      | 'auditRepository'
      | 'syncService'
    >,
  ) {}

  private get repo() {
    return this.deps.booksRepository;
  }

  // ── settings ──

  async settings() {
    const s = omit(await this.repo.settings(), 'id');
    return {
      ...s,
      booksStartDate: s.booksStartDate === null ? null : fromDateColumn(s.booksStartDate),
    };
  }

  async patchSettings(c: Caller, input: SettingsPatch) {
    await this.deps.runInTransaction(async (tx) => {
      const s = atVersion(
        await this.repo.lockSettings(tx),
        input.expectedVersion,
        'Accounting settings',
      );
      this.assertTest(s.ledgerMode, 'The start date of the live books is fixed');
      const opening = await this.deps.vouchersRepository.activeOpening(tx);
      if (opening !== null)
        throw conflict(
          'OPENING_EXISTS',
          `Opening balances ${opening.voucherNo} use this date: withdraw or cancel them first`,
        );
      const next = await this.repo.updateSettings(tx, {
        booksStartDate: input.booksStartDate === null ? null : toDateColumn(input.booksStartDate),
      });
      await this.audit(
        tx,
        c,
        'settings.update',
        { booksStartDate: s.booksStartDate },
        { booksStartDate: next.booksStartDate },
        input.reason,
      );
    });
    return this.settings();
  }

  /** Clears the test books and posts them again from their sources. */
  async rebuild(c: Caller, reason: string) {
    const journals = await this.deps.runInTransaction((tx) => this.rebuildIn(tx, c, reason));
    await this.deps.syncService.readAgain();
    return { ...(await this.settings()), journals };
  }

  /**
   * The test books begin with these balances (just approved): everything is posted again, without what
   * they hold. Returns their entry; the caller reads the sources again after COMMIT.
   */
  async openIn(tx: Tx, c: Caller, v: VoucherRow) {
    await this.deps.openingService.assertCurrent(tx, v);
    await this.rebuildIn(tx, c, `Opening balances ${v.voucherNo} approved`);
    return this.deps.ledgerRepository.bySourceKeys(tx, [`voucher:${v.id}`]);
  }

  /** Approved opening balances are taken out of the test books by a second person; the books are rebuilt without them. */
  async withdrawOpening(c: Caller, id: string, input: { expectedVersion: number; note: string }) {
    await this.deps.runInTransaction(async (tx) => {
      const v = inStatus(
        atVersion(
          await this.deps.vouchersRepository.lock(tx, id),
          input.expectedVersion,
          'Voucher',
        ),
        ['APPROVED'],
      );
      if (v.kind !== 'OPENING') throw conflict('NOT_OPENING', 'Reverse a manual journal instead');
      if (v.makerId === c.userId)
        throw samePerson('Someone other than the maker must withdraw the opening balances');
      this.assertTest(
        (await this.repo.lockSettings(tx)).ledgerMode,
        'Opening balances of the live books stay; correct them with a manual journal',
      );
      await this.deps.vouchersRepository.update(tx, id, {
        status: 'CANCELLED',
        decisionNote: input.note,
      });
      await this.deps.auditRepository.record(tx, actorOf(c), {
        action: 'voucher.withdraw',
        targetType: 'voucher',
        targetId: id,
        reason: input.note,
      });
      await this.rebuildIn(
        tx,
        c,
        `Opening balances ${v.voucherNo} withdrawn: ${input.note}`.slice(0, 500),
      );
    });
    await this.deps.syncService.readAgain();
    return this.deps.vouchersService.get(id);
  }

  /** Vouchers and payments post here; the records of the other services follow in the background, read from the start. */
  private async rebuildIn(tx: Tx, c: Caller, reason: string): Promise<number> {
    const s = await this.repo.lockSettings(tx);
    this.assertTest(s.ledgerMode, 'The live books can never be cleared');
    const before = {
      journals: await this.repo.journalCount(tx),
      lockedThrough: await this.deps.ledgerRepository.lockedThrough(tx),
    };
    // What approved opening balances hold stays out from here on; without them all is posted again.
    const { startsOn } = await this.deps.ledgerRepository.gate(tx);
    await this.deps.ledgerRepository.keepOpened(tx, startsOn);
    await this.deps.ledgerRepository.clear(tx);
    await this.deps.syncService.resetIn(tx);
    await this.repo.closePendingReopens(
      tx,
      'The test books were rebuilt: every month is open again',
    );
    const posted = await this.deps.ledgerService.post(
      tx,
      await this.deps.vouchersService.approvedEntries(tx),
    );
    const journals = posted.length + (await this.deps.paymentsService.repost(tx));
    await this.repo.updateSettings(tx, { rebuiltAt: new Date(), rebuiltBy: c.userId });
    await this.audit(tx, c, 'books.rebuild', before, { journals, startsOn }, reason);
    return journals;
  }

  private assertTest(mode: string, message: string): void {
    if (mode !== 'TEST') throw conflict('LIVE_BOOKS', message);
  }

  // ── overview ──

  async summary() {
    const [settings, totals, lockedThrough, pendingVouchers, pendingReopens] = await Promise.all([
      this.settings(),
      this.deps.ledgerRepository.totals(),
      this.deps.ledgerRepository.lockedThrough(),
      this.deps.vouchersRepository.pending(),
      this.repo.pendingReopens(),
    ]);
    return {
      ledgerMode: settings.ledgerMode,
      booksStartDate: settings.booksStartDate,
      rebuiltAt: settings.rebuiltAt,
      debitPaise: Number(totals.debit),
      creditPaise: Number(totals.credit),
      balanced: totals.debit === totals.credit,
      lockedThrough,
      pendingVouchers,
      pendingReopens,
    };
  }

  // ── months ──

  async periods() {
    const rows = await this.repo.periods();
    const last = rows.find((r) => r.status === 'LOCKED')?.period;
    return rows.map((r) => ({
      ...r,
      id: r.period,
      debitPaise: Number(r.debitPaise),
      canReopen: r.period === last,
    }));
  }

  /** Locks a finished month: earlier months first, nothing waiting, and the balances proved from the lines. */
  async lock(c: Caller, period: string, input: Decide) {
    await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockSettings(tx);
      const p = inStatus(
        atVersion(await this.repo.period(tx, period), input.expectedVersion, 'Month'),
        ['OPEN'],
      );
      if (period >= monthOf(istDay()))
        throw conflict('MONTH_NOT_OVER', 'This month is not over yet');
      const earlier = await this.repo.openBefore(tx, period);
      if (earlier !== null) throw conflict('EARLIER_MONTH_OPEN', `Lock ${earlier.period} first`);
      const waiting = await this.deps.vouchersRepository.pending(
        { from: toDateColumn(`${period}-01`), to: toDateColumn(firstOfNext(period)) },
        tx,
      );
      if (waiting > 0)
        throw conflict(
          'PENDING_VOUCHERS',
          `${String(waiting)} entries of this month wait for approval`,
          { waiting },
        );
      const proof = await this.repo.proof(tx, period);
      if (proof.difference !== 0 || proof.wrongBalances !== 0)
        throw conflict(
          'BOOKS_DO_NOT_AGREE',
          'The balances do not match the entries; call the developers',
          proof,
        );
      await this.repo.updatePeriod(tx, period, {
        status: 'LOCKED',
        lockedBy: c.userId,
        lockedAt: new Date(),
      });
      await this.deps.auditRepository.record(tx, actorOf(c), {
        action: 'period.lock',
        targetType: 'period',
        targetId: period,
        before: p,
        reason: input.note,
      });
    });
    return this.period(period);
  }

  private async period(period: string) {
    const row = (await this.periods()).find((r) => r.period === period);
    if (row === undefined) throw new NotFoundError('Month');
    return row;
  }

  // ── reopening (finance asks, the Managing Director decides) ──

  async reopenRequests(q: ReopenQuery) {
    return pageOf(await this.repo.reopenRequests(q), q.limit);
  }

  async reopenRequest(id: string) {
    const r = found(await this.repo.reopenRequest(id), 'Reopen request');
    return { ...r, history: await this.deps.auditRepository.history(id) };
  }

  async requestReopen(c: Caller, input: { period: string; reason: string }) {
    try {
      const id = await this.deps.runInTransaction(async (tx) => {
        await this.assertLastLocked(tx, input.period);
        const row = await this.repo.createReopen(tx, { ...input, requestedBy: c.userId });
        await this.auditReopen(tx, c, 'reopen.request', row.id, input.reason, {
          period: input.period,
        });
        return row.id;
      });
      return await this.reopenRequest(id);
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('ALREADY_EXISTS', 'A request for this month is already waiting');
      throw err;
    }
  }

  async approveReopen(c: Caller, id: string, input: Decide) {
    await this.decideReopen(c, id, input, 'APPROVED', async (tx, period) => {
      await this.assertLastLocked(tx, period);
      await this.repo.updatePeriod(tx, period, { status: 'OPEN', lockedBy: null, lockedAt: null });
      await this.deps.auditRepository.record(tx, actorOf(c), {
        action: 'period.reopen',
        targetType: 'period',
        targetId: period,
        reason: input.note,
      });
    });
    return this.reopenRequest(id);
  }

  async rejectReopen(c: Caller, id: string, input: Decide) {
    await this.decideReopen(c, id, input, 'REJECTED', () => Promise.resolve());
    return this.reopenRequest(id);
  }

  private async decideReopen(
    c: Caller,
    id: string,
    input: Decide,
    status: 'APPROVED' | 'REJECTED',
    effect: (tx: Tx, period: string) => Promise<void>,
  ) {
    // The role itself, not the permission: Super Admin holds every permission.
    if (!c.roles.includes(MANAGING_DIRECTOR_ROLE))
      throw new ForbiddenError('Only the Managing Director decides on reopening a month', {
        details: { reason: 'MD_ONLY' },
      });
    await this.deps.runInTransaction(async (tx) => {
      // Settings first, the order a rebuild takes them in.
      await this.repo.lockSettings(tx);
      const r = inStatus(
        atVersion(await this.repo.lockReopen(tx, id), input.expectedVersion, 'Reopen request'),
        ['PENDING'],
      );
      if (r.requestedBy === c.userId)
        throw samePerson('Someone other than the person who asked must decide');
      await effect(tx, r.period);
      await this.repo.updateReopen(tx, id, {
        status,
        decidedBy: c.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      });
      await this.auditReopen(
        tx,
        c,
        status === 'APPROVED' ? 'reopen.approve' : 'reopen.reject',
        id,
        input.note ?? null,
        { period: r.period },
      );
    });
  }

  /** Only the newest locked month can be reopened, so locked months are always one unbroken run. */
  private async assertLastLocked(tx: Tx, period: string): Promise<void> {
    const last = await this.deps.ledgerRepository.lockedThrough(tx);
    if (last === null || last < period)
      throw conflict('MONTH_NOT_LOCKED', 'This month is not locked');
    if (last > period)
      throw conflict('LATER_MONTH_LOCKED', `Reopen ${last} first`, { lockedThrough: last });
  }

  private auditReopen(
    tx: Tx,
    c: Caller,
    action: string,
    id: string,
    reason: string | null,
    after: object,
  ) {
    return this.deps.auditRepository.record(tx, actorOf(c), {
      action,
      targetType: 'reopen_request',
      targetId: id,
      after,
      reason,
    });
  }

  private audit(tx: Tx, c: Caller, action: string, before: object, after: object, reason: string) {
    return this.deps.auditRepository.record(tx, actorOf(c), {
      action,
      targetType: 'settings',
      targetId: 'books',
      before,
      after,
      reason,
    });
  }
}
