import { NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import {
  fromDateColumn,
  fyLabel,
  fyStart,
  istDay,
  monthOf,
  toDateColumn,
} from '../../shared/clock.js';
import { conflict, found, omit, pageOf, plain, takeNumbers } from '../../shared/helpers.js';
import type { JournalQuery, LedgerPosition, LedgerScope } from './ledger.repository.js';

/** One side of an entry: exactly one of debit / credit is above 0. */
export interface EntryLine {
  accountId: string;
  debitPaise: number;
  creditPaise: number;
  partyId: string | null;
  gstin: string | null;
  warehouseId: string | null;
  note: string | null;
}

/** What an entry comes from (the filter of the journal list). */
export const SOURCE_TYPES = [
  'MANUAL',
  'OPENING',
  'SALE',
  'PURCHASE',
  'CREDIT_NOTE',
  'RECEIPT',
  'REFUND',
  'VENDOR_DUE',
  'STOCK_LOSS',
  'VENDOR_PAYMENT',
  'DEDUCTION',
  'MONTH_END',
  'WALLET',
  'POINTS',
  'SERVICE',
  'AD',
  'DRIVER',
  'BILL',
  'PAYMENT',
  'TAX',
  'TRANSFER',
  'VALUATION',
  'GATEWAY',
  'BANK',
] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export interface Entry {
  sourceType: SourceType;
  /** The fact behind the entry; the same key never posts twice. */
  sourceKey: string;
  sourceNo: string | null;
  entryDate: string;
  narration: string;
  postedBy: string | null;
  lines: EntryLine[];
}

export interface LedgerQuery extends LedgerScope {
  from?: string;
  to?: string;
  cursor?: string;
  limit: number;
}

const FAR = '2099-12-31';
/** Lines of one entry a page shows. */
export const SHOWN_LINES = 200;

/** The general ledger. `post` is the ONLY way anything enters it. */
export class LedgerService {
  constructor(private readonly deps: Pick<Cradle, 'ledgerRepository' | 'documentsService'>) {}

  private get repo() {
    return this.deps.ledgerRepository;
  }

  /** The accounts and parties a set of lines names. */
  private async facts(tx: Tx | undefined, lines: readonly EntryLine[]) {
    const partyIds = [...new Set(lines.flatMap((l) => (l.partyId === null ? [] : [l.partyId])))];
    const accounts = await this.repo.accounts(tx, [...new Set(lines.map((l) => l.accountId))]);
    const parties = partyIds.length === 0 ? [] : await this.repo.parties(tx, partyIds);
    return {
      accounts: new Map(accounts.map((a) => [a.id, a])),
      parties: new Map(parties.map((p) => [p.id, p])),
    };
  }

  /** Checks lines typed by a person: also refuses accounts and parties no longer in use. Returns the total. */
  async check(
    tx: Tx | undefined,
    lines: readonly EntryLine[],
    opts: { active: boolean },
  ): Promise<number> {
    return this.verify(lines, await this.facts(tx, lines), opts.active);
  }

  /** Debits = credits, known accounts, and the party / GSTIN each account asks for. */
  private verify(
    lines: readonly EntryLine[],
    { accounts, parties }: Awaited<ReturnType<LedgerService['facts']>>,
    active: boolean,
  ): number {
    const issues: { path: string; message: string }[] = [];
    const debit = lines.reduce((sum, l) => sum + l.debitPaise, 0);
    const credit = lines.reduce((sum, l) => sum + l.creditPaise, 0);
    if (debit !== credit || debit === 0 || !Number.isSafeInteger(debit))
      issues.push({
        path: 'lines',
        message: `Debits (₹${(debit / 100).toFixed(2)}) and credits (₹${(credit / 100).toFixed(2)}) must be equal`,
      });
    lines.forEach((l, i) => {
      const at = (field: string, message: string) =>
        issues.push({ path: `lines.${String(i)}.${field}`, message });
      const a = accounts.get(l.accountId);
      if (a === undefined) return void at('accountId', 'Unknown account');
      if (active && !a.active) at('accountId', `${a.code} ${a.name} is not in use`);
      if (a.gstinRequired && l.gstin === null)
        at('gstin', `${a.name} needs the GSTIN it belongs to`);
      const p = l.partyId === null ? undefined : parties.get(l.partyId);
      if (l.partyId !== null && p === undefined) at('partyId', 'Unknown party');
      else if (active && p?.active === false) at('partyId', `${p.name} is not in use`);
      else if (a.partyType !== null && p?.type !== a.partyType)
        at('partyId', `${a.name} needs a party of type ${a.partyType}`);
    });
    if (issues.length > 0) throw new ValidationError(issues);
    return debit;
  }

  /**
   * Posts entries in the caller's transaction, once per `sourceKey` (a repeat answers with the entry
   * already there). The database checks it all again: balance at COMMIT, open month, no later change.
   */
  async post(
    tx: Tx,
    entries: readonly Entry[],
  ): Promise<{ id: string; journalNo: string; sourceKey: string }[]> {
    if (entries.length === 0) return [];
    const { startsOn } = await this.repo.gate(tx);
    await this.repo.postingLock(tx);
    const done = await this.repo.bySourceKeys(
      tx,
      entries.map((e) => e.sourceKey),
    );
    const known = new Set(done.map((d) => d.sourceKey));
    const fresh = entries
      .filter((e) => !known.has(e.sourceKey))
      .sort((a, b) => a.entryDate.localeCompare(b.entryDate));

    const locked = await this.repo.lockedThrough(tx);
    const facts = await this.facts(
      tx,
      fresh.flatMap((e) => e.lines),
    );
    for (const e of fresh) {
      this.verify(e.lines, facts, false);
      this.assertOpen(e.entryDate, locked, startsOn);
    }

    const next = new Map<string, number>();
    for (const fy of new Set(fresh.map((e) => fyLabel(e.entryDate))))
      next.set(
        fy,
        await takeNumbers(tx, 'JV', fy, fresh.filter((e) => fyLabel(e.entryDate) === fy).length),
      );
    const posted = fresh.map((e) => {
      const fy = fyLabel(e.entryDate);
      const n = next.get(fy) ?? 1;
      next.set(fy, n + 1);
      return {
        id: uuidv7(),
        journalNo: `JV-${fy}-${String(n).padStart(6, '0')}`,
        sourceKey: e.sourceKey,
        entry: e,
      };
    });
    if (posted.length > 0)
      await this.repo.insert(
        tx,
        posted.map(({ id, journalNo, entry: e }) => ({
          id,
          journalNo,
          entryDate: toDateColumn(e.entryDate),
          period: monthOf(e.entryDate),
          sourceType: e.sourceType,
          sourceKey: e.sourceKey,
          sourceNo: e.sourceNo,
          narration: e.narration,
          totalPaise: BigInt(e.lines.reduce((sum, l) => sum + l.debitPaise, 0)),
          postedBy: e.postedBy,
        })),
        posted.flatMap(({ id, entry: e }) =>
          e.lines.map((l, i) => ({
            journalId: id,
            lineNo: i + 1,
            entryDate: toDateColumn(e.entryDate),
            ...l,
            debitPaise: BigInt(l.debitPaise),
            creditPaise: BigInt(l.creditPaise),
          })),
        ),
      );
    return [
      ...done,
      ...posted.map(({ id, journalNo, sourceKey }) => ({ id, journalNo, sourceKey })),
    ];
  }

  /** The bank or cash account money moved on; without a choice the bank account of the chart. */
  async moneyAccount(tx: Tx, accountId: string | null | undefined): Promise<string> {
    if (accountId == null)
      return found((await this.repo.systemAccounts(tx)).get('BANK') ?? null, 'Bank account');
    const [a] = await this.repo.accounts(tx, [accountId]);
    if (a?.groupName !== 'Cash and bank' || !a.active)
      throw new ValidationError([
        { path: 'accountId', message: 'Choose a bank or cash account that is in use' },
      ]);
    return a.id;
  }

  /** 409 when the day is in a locked month (or before one), or before the books begin. */
  assertOpen(day: string, lockedThrough: string | null, startsOn: string | null): void {
    if (startsOn !== null && day < startsOn)
      throw conflict(
        'BEFORE_BOOKS_START',
        `The books start on ${startsOn}; earlier entries are in the opening balances`,
        { startsOn },
      );
    if (lockedThrough !== null && monthOf(day) <= lockedThrough)
      throw conflict(
        'MONTH_LOCKED',
        `The books are locked up to ${lockedThrough}; use a later date`,
        { lockedThrough },
      );
  }

  // ── reads ──

  async journals(q: JournalQuery) {
    const page = pageOf(await this.repo.journals(q), q.limit);
    return {
      ...page,
      items: page.items.map((j) => ({ ...j, entryDate: fromDateColumn(j.entryDate) })),
    };
  }

  async journal(id: string) {
    const { lines, _count, ...j } = found(await this.repo.journal(id, SHOWN_LINES), 'Journal');
    return {
      ...plain(j),
      lineCount: _count.lines,
      entryDate: fromDateColumn(j.entryDate),
      document: await this.deps.documentsService.behind(j.sourceKey),
      lines: lines.map((line) => ({
        ...plain(omit(line, 'account', 'party', 'journalId', 'entryDate', 'id')),
        id: line.id.toString(),
        accountCode: line.account.code,
        accountName: line.account.name,
        partyName: line.party?.name ?? null,
      })),
    };
  }

  /** The lines of one account with a running balance (positive = debit). Default: this financial year. */
  async ledger(q: LedgerQuery) {
    const { from, floor } = await this.range(q);
    let after: LedgerPosition = { day: from, id: 0n };
    if (q.cursor !== undefined) {
      const at = await this.repo.linePosition(q.accountId, BigInt(q.cursor));
      if (at === null) throw new NotFoundError('Ledger line');
      after = at;
    }
    const [base, rows] = await Promise.all([
      this.repo.cumulative(q, after, floor),
      this.repo.lines(q, after, q.to ?? FAR, q.limit + 1),
    ]);
    let running = base.debit - base.credit;
    const items = rows.slice(0, q.limit).map((r) => {
      running += r.debitPaise - r.creditPaise;
      return {
        ...plain(r),
        id: r.id.toString(),
        entryDate: fromDateColumn(r.entryDate),
        balancePaise: Number(running),
      };
    });
    return {
      items,
      nextCursor: rows.length > q.limit ? (items.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /** Opening, movement and closing of the same range. */
  async ledgerTotals(q: Omit<LedgerQuery, 'cursor' | 'limit'>) {
    const { from, floor, account } = await this.range(q);
    const [open, close] = await Promise.all([
      this.repo.cumulative(q, { day: from, id: 0n }, floor),
      this.repo.cumulative(q, { day: q.to ?? FAR, id: BigInt(Number.MAX_SAFE_INTEGER) }, floor),
    ]);
    return {
      account,
      from,
      to: q.to ?? null,
      openingPaise: Number(open.debit - open.credit),
      debitPaise: Number(close.debit - open.debit),
      creditPaise: Number(close.credit - open.credit),
      closingPaise: Number(close.debit - close.credit),
    };
  }

  private async range(q: { accountId: string; from?: string }) {
    const account = found(await this.repo.account(q.accountId), 'Account');
    const from = q.from ?? fyStart(istDay());
    const restarts = account.type === 'INCOME' || account.type === 'EXPENSE';
    return { account, from, floor: restarts ? monthOf(fyStart(from)) : null };
  }
}
