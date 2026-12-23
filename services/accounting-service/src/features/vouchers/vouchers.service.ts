import { ValidationError } from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { fromDateColumn, fyLabel, istDay, toDateColumn } from '../../shared/clock.js';
import {
  actorOf,
  atVersion,
  conflict,
  found,
  inStatus,
  pageOf,
  plain,
  samePerson,
  takeNumbers,
} from '../../shared/helpers.js';
import type { Entry, EntryLine } from '../ledger/index.js';
import type { VoucherQuery, VoucherRow } from './vouchers.repository.js';

type LineInput = Partial<EntryLine> & { accountId: string };
export interface VoucherInput {
  kind: 'MANUAL' | 'OPENING';
  /** MANUAL only; opening balances always carry the books start date. */
  entryDate?: string;
  narration: string;
  lines: LineInput[];
}
export interface Decide {
  expectedVersion: number;
  note?: string | null;
}
export interface ReverseInput {
  entryDate?: string;
  reason: string;
}

const NO: Record<string, string> = { MANUAL: 'MJ', OPENING: 'OB' };
const linesOf = (v: Pick<VoucherRow, 'lines'>) => v.lines as unknown as EntryLine[];
const full = (l: LineInput): EntryLine => ({
  accountId: l.accountId,
  debitPaise: l.debitPaise ?? 0,
  creditPaise: l.creditPaise ?? 0,
  partyId: l.partyId ?? null,
  gstin: l.gstin ?? null,
  warehouseId: l.warehouseId ?? null,
  note: l.note ?? null,
});

/**
 * Entries people make. PENDING_APPROVAL → APPROVED (posted in the same transaction) | REJECTED |
 * CANCELLED. The approver is never the maker, Super Admin included (exception to D-82).
 */
export class VouchersService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'vouchersRepository'
      | 'ledgerRepository'
      | 'ledgerService'
      | 'runInTransaction'
      | 'auditRepository'
    >,
  ) {}

  private get repo() {
    return this.deps.vouchersRepository;
  }

  async list(q: VoucherQuery) {
    const page = pageOf(await this.repo.list(q), q.limit);
    return {
      ...page,
      items: page.items.map((v) => ({ ...v, entryDate: fromDateColumn(v.entryDate) })),
    };
  }

  async get(id: string) {
    const v = found(await this.repo.get(id), 'Voucher');
    const lines = linesOf(v);
    const partyIds = lines.flatMap((l) => (l.partyId === null ? [] : [l.partyId]));
    const [accounts, parties, journal, reversedBy, original, history] = await Promise.all([
      this.deps.ledgerRepository.accounts(
        undefined,
        lines.map((l) => l.accountId),
      ),
      this.deps.ledgerRepository.parties(undefined, partyIds),
      v.status === 'APPROVED' ? this.deps.ledgerRepository.journalOf(`voucher:${id}`) : null,
      this.repo.reversalOf(id),
      v.reversesId === null ? null : this.repo.get(v.reversesId),
      this.deps.auditRepository.history(id),
    ]);
    const account = new Map(accounts.map((a) => [a.id, a]));
    const party = new Map(parties.map((p) => [p.id, p.name]));
    return {
      ...plain(v),
      entryDate: fromDateColumn(v.entryDate),
      lines: lines.map((l) => ({
        ...l,
        accountCode: account.get(l.accountId)?.code ?? null,
        accountName: account.get(l.accountId)?.name ?? null,
        partyName: l.partyId === null ? null : (party.get(l.partyId) ?? null),
      })),
      journalId: journal?.id ?? null,
      journalNo: journal?.journalNo ?? null,
      reversesNo: original?.voucherNo ?? null,
      reversedBy,
      history,
    };
  }

  async create(c: Caller, input: VoucherInput) {
    const lines = input.lines.map(full);
    return this.save(c, async (tx) => {
      const entryDate =
        input.kind === 'OPENING'
          ? await this.openingDate(tx, lines)
          : (input.entryDate ?? istDay());
      if (input.kind === 'MANUAL' && entryDate > istDay())
        throw new ValidationError([
          { path: 'entryDate', message: 'The date cannot be in the future' },
        ]);
      return { kind: input.kind, entryDate, narration: input.narration, lines, reversesId: null };
    });
  }

  /** A new voucher with every debit and credit swapped; it needs its own approval. */
  async reverse(c: Caller, id: string, input: ReverseInput) {
    const v = inStatus(found(await this.repo.get(id), 'Voucher'), ['APPROVED']);
    if (v.kind !== 'MANUAL' || v.reversesId !== null)
      throw conflict(
        'NOT_REVERSIBLE',
        'Only a manual journal can be reversed; for anything else make a new manual journal',
      );
    const entryDate = input.entryDate ?? istDay();
    if (entryDate < fromDateColumn(v.entryDate) || entryDate > istDay())
      throw new ValidationError([
        { path: 'entryDate', message: 'Choose a day from the original entry up to today' },
      ]);
    return this.save(c, () =>
      Promise.resolve({
        kind: 'MANUAL' as const,
        entryDate,
        narration: `Reversal of ${v.voucherNo}: ${input.reason}`.slice(0, 500),
        lines: linesOf(v).map((l) => ({
          ...l,
          debitPaise: l.creditPaise,
          creditPaise: l.debitPaise,
        })),
        reversesId: v.id,
      }),
    );
  }

  async approve(c: Caller, id: string, input: Decide) {
    await this.deps.runInTransaction(async (tx) => {
      const v = await this.pending(tx, id, input.expectedVersion);
      if (v.makerId === c.userId) throw samePerson('Someone other than the maker must approve');
      // An account may have gone out of use since; a reversal still has to go back to it.
      if (v.reversesId === null)
        await this.deps.ledgerService.check(tx, linesOf(v), { active: true });
      await this.repo.update(tx, id, {
        status: 'APPROVED',
        decidedBy: c.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      });
      const [journal] = await this.deps.ledgerService.post(tx, [this.entryOf(v)]);
      await this.audit(tx, c, 'voucher.approve', id, { journalNo: journal?.journalNo }, input.note);
    });
    return this.get(id);
  }

  async reject(c: Caller, id: string, input: Decide) {
    await this.deps.runInTransaction(async (tx) => {
      const v = await this.pending(tx, id, input.expectedVersion);
      if (v.makerId === c.userId) throw samePerson('This is your own entry: cancel it instead');
      await this.repo.update(tx, id, {
        status: 'REJECTED',
        decidedBy: c.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      });
      await this.audit(tx, c, 'voucher.reject', id, null, input.note);
    });
    return this.get(id);
  }

  /** The maker takes back an entry nobody has decided yet. */
  async cancel(c: Caller, id: string, input: Decide) {
    await this.deps.runInTransaction(async (tx) => {
      const v = await this.pending(tx, id, input.expectedVersion);
      if (v.makerId !== c.userId)
        throw conflict(
          'NOT_MAKER',
          'Only the person who made this entry can cancel it; an approver can reject it',
        );
      await this.repo.update(tx, id, { status: 'CANCELLED', decisionNote: input.note ?? null });
      await this.audit(tx, c, 'voucher.cancel', id, null, input.note);
    });
    return this.get(id);
  }

  /** What a rebuild of the test books posts again. */
  async approvedEntries(tx: Tx): Promise<Entry[]> {
    return (await this.repo.approved(tx)).map((v) => this.entryOf(v));
  }

  private entryOf(v: VoucherRow): Entry {
    return {
      sourceType: v.kind as Entry['sourceType'],
      sourceKey: `voucher:${v.id}`,
      sourceNo: v.voucherNo,
      entryDate: fromDateColumn(v.entryDate),
      narration: v.narration,
      postedBy: v.makerId,
      lines: linesOf(v),
    };
  }

  /** Opening balances carry the books start date. Income and expense only when the books start mid-year. */
  private async openingDate(tx: Tx, lines: EntryLine[]): Promise<string> {
    const { booksStartDate } = await this.repo.settings(tx);
    if (booksStartDate === null)
      throw conflict(
        'BOOKS_START_NOT_SET',
        'Set the books start date in Accounting settings first',
      );
    const day = fromDateColumn(booksStartDate);
    if (day.slice(5, 7) === '04') {
      const types = new Map(
        (
          await this.deps.ledgerRepository.accounts(
            tx,
            lines.map((l) => l.accountId),
          )
        ).map((a) => [a.id, a.type]),
      );
      const issues = lines.flatMap((l, i) =>
        ['INCOME', 'EXPENSE'].includes(types.get(l.accountId) ?? '')
          ? [
              {
                path: `lines.${String(i)}.accountId`,
                message:
                  'The books start on 1 April: income and expense begin at zero (use Retained earnings)',
              },
            ]
          : [],
      );
      if (issues.length > 0) throw new ValidationError(issues);
    }
    return day;
  }

  private async save(
    c: Caller,
    build: (tx: Tx) => Promise<{
      kind: 'MANUAL' | 'OPENING';
      entryDate: string;
      narration: string;
      lines: EntryLine[];
      reversesId: string | null;
    }>,
  ) {
    try {
      const id = await this.deps.runInTransaction(async (tx) => {
        const v = await build(tx);
        const total = await this.deps.ledgerService.check(tx, v.lines, {
          active: v.reversesId === null,
        });
        this.deps.ledgerService.assertOpen(
          v.entryDate,
          await this.deps.ledgerRepository.lockedThrough(tx),
        );
        const { ledgerMode, booksStartDate } = await this.repo.settings(tx);
        if (
          ledgerMode === 'LIVE' &&
          booksStartDate !== null &&
          v.entryDate < fromDateColumn(booksStartDate)
        )
          throw conflict(
            'BEFORE_BOOKS_START',
            `The books start on ${fromDateColumn(booksStartDate)}`,
          );
        const fy = fyLabel(istDay());
        const kind = NO[v.kind] ?? 'MJ';
        const row = await this.repo.create(tx, {
          ...v,
          voucherNo: `${kind}-${fy}-${String(await takeNumbers(tx, kind, fy)).padStart(4, '0')}`,
          entryDate: toDateColumn(v.entryDate),
          lines: v.lines,
          totalPaise: BigInt(total),
          makerId: c.userId,
        });
        await this.audit(tx, c, 'voucher.create', row.id, row, null);
        return row.id;
      });
      return await this.get(id);
    } catch (err) {
      // Partial unique indexes: acc_vouchers_one_opening · acc_vouchers_one_reversal.
      if (!isUniqueViolation(err)) throw err;
      throw conflict('ALREADY_EXISTS', 'There is already one waiting for approval or approved');
    }
  }

  private async pending(tx: Tx, id: string, expectedVersion: number): Promise<VoucherRow> {
    return inStatus(atVersion(await this.repo.lock(tx, id), expectedVersion, 'Voucher'), [
      'PENDING_APPROVAL',
    ]);
  }

  private audit(
    tx: Tx,
    c: Caller,
    action: string,
    id: string,
    after: object | null,
    reason: string | null | undefined,
  ) {
    return this.deps.auditRepository.record(tx, actorOf(c), {
      action,
      targetType: 'voucher',
      targetId: id,
      after,
      reason: reason ?? null,
    });
  }
}
