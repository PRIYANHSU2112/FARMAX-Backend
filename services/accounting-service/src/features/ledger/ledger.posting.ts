import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, monthOf } from '../../shared/clock.js';
import type { Entry, EntryLine, SourceType } from './ledger.service.js';

/** One leg of an automatic entry, named by the account's system key. Zero legs are left out. */
export interface Leg {
  account: string;
  dr?: number;
  cr?: number;
  partyId?: string | null;
  gstin?: string | null;
  warehouseId?: string | null;
  note?: string | null;
}

/** One fact of another service as an entry of the books. */
export interface Fact {
  /** Unique per fact: whoever sends it again, it posts once. */
  key: string;
  type: SourceType;
  no: string | null;
  /** The day it happened (IST). */
  date: string;
  text: string;
  legs: readonly Leg[];
  by?: string | null;
}

export type PartyType = 'VENDOR' | 'SUPPLIER' | 'PROVIDER' | 'DRIVER' | 'CUSTOMER' | 'OTHER';

const firstOfNext = (period: string): string => {
  const d = new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 1));
  return fromDateColumn(d);
};

/**
 * Turns facts into journal entries. A fact of a locked month posts on the first day of the next open
 * month and keeps its own date in the text; a fact before the start of the LIVE books is left out (it
 * is inside the opening balances).
 */
export class LedgerPosting {
  private accounts: Map<string, string> | undefined;

  constructor(private readonly deps: Pick<Cradle, 'ledgerRepository' | 'ledgerService'>) {}

  /** System accounts are seeded and never deleted: read once. */
  private async accountId(tx: Tx, key: string): Promise<string> {
    if (this.accounts?.has(key) !== true)
      this.accounts = await this.deps.ledgerRepository.systemAccounts(tx);
    const id = this.accounts.get(key);
    if (id === undefined) throw new Error(`No account has the system key ${key}`);
    return id;
  }

  /** Posts facts once each; answers with the keys that are in the books now. */
  async post(tx: Tx, facts: readonly Fact[]): Promise<Set<string>> {
    if (facts.length === 0) return new Set();
    const { ledgerRepository, ledgerService } = this.deps;
    const [books, locked] = [
      await ledgerRepository.gate(tx),
      await ledgerRepository.lockedThrough(tx),
    ];
    const start =
      books.ledgerMode === 'LIVE' && books.booksStartDate !== null
        ? fromDateColumn(books.booksStartDate)
        : null;
    const entries = new Map<string, Entry>();
    for (const f of facts) {
      if (start !== null && f.date < start) continue;
      const lines: EntryLine[] = [];
      for (const l of f.legs) {
        const net = (l.dr ?? 0) - (l.cr ?? 0);
        if (net === 0) continue;
        lines.push({
          accountId: await this.accountId(tx, l.account),
          debitPaise: Math.max(net, 0),
          creditPaise: Math.max(-net, 0),
          partyId: l.partyId ?? null,
          gstin: l.gstin ?? null,
          warehouseId: l.warehouseId ?? null,
          note: l.note?.slice(0, 200) ?? null,
        });
      }
      if (lines.length === 0) continue;
      const late = locked !== null && monthOf(f.date) <= locked;
      entries.set(f.key, {
        sourceType: f.type,
        sourceKey: f.key,
        sourceNo: f.no,
        entryDate: late ? firstOfNext(locked) : f.date,
        narration: `${f.text}${late ? ` (dated ${f.date}; that month is locked)` : ''}`.slice(
          0,
          500,
        ),
        postedBy: f.by ?? null,
        lines,
      });
    }
    const posted = await ledgerService.post(tx, [...entries.values()]);
    return new Set(posted.map((p) => p.sourceKey));
  }

  /** The party of an owner's record, created on first use. Without a name it keeps the one it has. */
  party(
    tx: Tx,
    p: { type: PartyType; refId: string; name?: string | null; gstin?: string | null },
  ): Promise<string> {
    return this.deps.ledgerRepository.putParty(tx, p);
  }
}
