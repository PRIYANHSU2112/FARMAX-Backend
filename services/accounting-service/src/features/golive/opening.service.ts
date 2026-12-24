import { ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, fyStart, istDay, monthOf } from '../../shared/clock.js';
import { conflict } from '../../shared/helpers.js';
import type { EntryLine } from '../ledger/index.js';
import type { VoucherRow } from '../vouchers/index.js';

/** What the books looked like when the balances were taken; kept on the voucher as its reference. */
const stampOf = (b: { entries: number; debitPaise: number }): string =>
  `${String(b.entries)} entries, ₹${(b.debitPaise / 100).toFixed(2)}`;

const side = (paise: number) => ({
  debitPaise: Math.max(paise, 0),
  creditPaise: Math.max(-paise, 0),
});
const blank = { partyId: null, gstin: null, warehouseId: null, note: null };

/**
 * The balances the books begin with. They can come from the test books: every balance at the end of the
 * month before the start, GST per GSTIN, the rest per party. What does not add up is the profit of
 * earlier years.
 */
export class OpeningService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'booksRepository' | 'ledgerRepository' | 'vouchersRepository'
    >,
  ) {}

  /** Checks and completes opening balances somebody enters. */
  async lines(
    tx: Tx,
    typed: EntryLine[],
    fromBooks: boolean,
  ): Promise<{ entryDate: string; lines: EntryLine[]; reference: string | null }> {
    const s = await this.deps.booksRepository.settings(tx);
    if (s.ledgerMode === 'LIVE')
      throw conflict(
        'LIVE_BOOKS',
        'The books are live: correct an opening balance with a manual journal',
      );
    if (s.booksStartDate === null)
      throw conflict('BOOKS_START_NOT_SET', 'Set the books start date first');
    const day = fromDateColumn(s.booksStartDate);
    if (day > istDay())
      throw conflict(
        'BOOKS_NOT_STARTED',
        `The books start on ${day}: their opening balances can be made from that day on`,
      );
    await this.noProfit(tx, day, typed);
    if (!fromBooks) return { entryDate: day, lines: typed, reference: null };
    const lines = await this.taken(tx, day, typed);
    if (lines.length === 0)
      throw conflict(
        'NOTHING_BEFORE',
        `The books hold nothing before ${day}: opening balances are not needed`,
      );
    return {
      entryDate: day,
      lines,
      reference: stampOf(await this.deps.ledgerRepository.before(tx, day)),
    };
  }

  /** Balances taken from the books must still be what the books say. */
  async assertCurrent(tx: Tx, v: Pick<VoucherRow, 'entryDate' | 'reference'>): Promise<void> {
    const day = fromDateColumn(v.entryDate);
    if (
      v.reference !== null &&
      v.reference !== stampOf(await this.deps.ledgerRepository.before(tx, day))
    )
      throw conflict(
        'OPENING_OUTDATED',
        `The books before ${day} changed since these balances were taken: reject them and take them again`,
      );
  }

  /** What the test books would hand over today, per account. */
  async preview() {
    const { ledgerRepository, vouchersRepository, booksRepository } = this.deps;
    const [s, voucher] = await Promise.all([
      booksRepository.settings(),
      vouchersRepository.activeOpening(),
    ]);
    const startsOn = s.booksStartDate === null ? null : fromDateColumn(s.booksStartDate);
    const open = startsOn !== null && s.ledgerMode === 'TEST' && voucher?.status !== 'APPROVED';
    const lines = open ? await this.taken(undefined, startsOn, []) : [];
    const accounts = await ledgerRepository.accounts(undefined, [
      ...new Set(lines.map((l) => l.accountId)),
    ]);
    const { entries } = open ? await ledgerRepository.before(undefined, startsOn) : { entries: 0 };
    return {
      startsOn,
      started: startsOn !== null && startsOn <= istDay(),
      voucher,
      entries,
      totalPaise: lines.reduce((n, l) => n + l.debitPaise, 0),
      accounts: accounts
        .sort((a, b) => a.code.localeCompare(b.code))
        .map((a) => {
          const own = lines.filter((l) => l.accountId === a.id);
          return {
            id: a.id,
            code: a.code,
            name: a.name,
            debitPaise: own.reduce((n, l) => n + l.debitPaise, 0),
            creditPaise: own.reduce((n, l) => n + l.creditPaise, 0),
            lines: own.length,
          };
        }),
    };
  }

  /** The balances of the books; an account somebody typed keeps the typed figure (0 = left out). */
  private async taken(
    tx: Tx | undefined,
    day: string,
    typed: readonly EntryLine[],
  ): Promise<EntryLine[]> {
    const { ledgerRepository } = this.deps;
    const retained = (await ledgerRepository.systemAccounts(tx)).get('RETAINED_EARNINGS') ?? '';
    const own = new Set(typed.map((l) => l.accountId));
    const books = await ledgerRepository.balancesBefore(tx, monthOf(day), monthOf(fyStart(day)));
    const lines: EntryLine[] = [
      ...books
        .filter((b) => b.accountId !== retained && !own.has(b.accountId))
        .map(({ paise, ...b }) => ({ ...blank, ...b, ...side(paise) })),
      ...typed.filter((l) => l.debitPaise !== l.creditPaise),
    ];
    const rest = lines.reduce((n, l) => n + l.debitPaise - l.creditPaise, 0);
    if (rest !== 0 && !own.has(retained))
      lines.push({ ...blank, accountId: retained, ...side(-rest), note: 'What is left' });
    return lines;
  }

  /** On 1 April income and expense begin at zero; books that start mid-year carry them on. */
  private async noProfit(tx: Tx, day: string, lines: readonly EntryLine[]): Promise<void> {
    if (day !== fyStart(day)) return;
    const accounts = await this.deps.ledgerRepository.accounts(tx, [
      ...new Set(lines.map((l) => l.accountId)),
    ]);
    const yearly = new Set(
      accounts.filter((a) => a.type === 'INCOME' || a.type === 'EXPENSE').map((a) => a.id),
    );
    const issues = lines.flatMap((l, i) =>
      yearly.has(l.accountId)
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
}
