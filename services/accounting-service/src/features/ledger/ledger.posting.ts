import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { openDay } from '../../shared/clock.js';
import type { Entry, EntryLine, SourceType } from './ledger.service.js';

/** One side of an entry. Zero legs are left out. */
export interface Leg {
  /** System key, or the id of an account a person chose. */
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

/**
 * Turns facts into journal entries. What is inside the opening balances is left out. A late fact, of a
 * locked month or from before the books began, posts on the first open day and keeps its own date in
 * the text.
 */
export class LedgerPosting {
  private accounts: Map<string, string> | undefined;

  constructor(private readonly deps: Pick<Cradle, 'ledgerRepository' | 'ledgerService'>) {}

  /** System accounts are seeded and never deleted: read once. */
  private async accountId(tx: Tx, key: string): Promise<string> {
    if (key.includes('-')) return key;
    if (this.accounts?.has(key) !== true)
      this.accounts = await this.deps.ledgerRepository.systemAccounts(tx);
    const id = this.accounts.get(key);
    if (id === undefined) throw new Error(`No account has the system key ${key}`);
    return id;
  }

  async lines(tx: Tx, legs: readonly Leg[]): Promise<EntryLine[]> {
    const lines: EntryLine[] = [];
    for (const l of legs) {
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
    return lines;
  }

  /** Posts facts once each; answers with the keys that are in the books now. */
  async post(tx: Tx, facts: readonly Fact[]): Promise<Set<string>> {
    if (facts.length === 0) return new Set();
    const { ledgerRepository, ledgerService } = this.deps;
    const { startsOn } = await ledgerRepository.gate(tx);
    const locked = await ledgerRepository.lockedThrough(tx);
    const opened = await ledgerRepository.openedKeys(
      tx,
      facts.flatMap((f) => (startsOn !== null && f.date < startsOn ? [f.key] : [])),
    );
    const entries = new Map<string, Entry>();
    for (const f of facts) {
      if (opened.has(f.key)) continue;
      const lines = await this.lines(tx, f.legs);
      if (lines.length === 0) continue;
      const day = openDay(f.date, locked, startsOn);
      const late =
        day === f.date
          ? ''
          : ` (dated ${f.date}, ${day === startsOn ? 'before the books began' : 'a locked month'})`;
      entries.set(f.key, {
        sourceType: f.type,
        sourceKey: f.key,
        sourceNo: f.no,
        entryDate: day,
        narration: `${f.text.slice(0, 500 - late.length)}${late}`,
        postedBy: f.by ?? null,
        lines,
      });
    }
    const posted = await ledgerService.post(tx, [...entries.values()]);
    return new Set(posted.map((p) => p.sourceKey));
  }

  /** Is this fact in the books already, by itself or inside the opening balances? */
  async isPosted(tx: Tx, key: string): Promise<boolean> {
    const { ledgerRepository } = this.deps;
    return (
      (await ledgerRepository.bySourceKeys(tx, [key])).length > 0 ||
      (await ledgerRepository.openedKeys(tx, [key])).has(key)
    );
  }

  /** The party of an owner's record, created on first use. Without a name it keeps the one it has. */
  party(
    tx: Tx,
    p: { type: PartyType; refId: string; name?: string | null; gstin?: string | null },
  ): Promise<string> {
    return this.deps.ledgerRepository.putParty(tx, p);
  }
}
