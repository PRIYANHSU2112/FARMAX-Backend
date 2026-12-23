import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { DocumentInput, DocumentRow } from '../documents/index.js';
import type { Fact, PartyType } from '../ledger/index.js';
import { type RuleKey, type RuleSet, type RuleValue, ruleOn } from '../rules/index.js';

/** A record that cannot post yet, in words Finance understands. It stays in "Needs attention". */
export class CannotPost extends Error {}

/**
 * What a source reader works with: one transaction, the registers, the parties and a list of facts
 * posted together at the end.
 */
export class SyncContext {
  private readonly facts = new Map<string, Fact>();
  private readonly parties = new Map<string, string>();

  constructor(
    readonly tx: Tx,
    private readonly deps: Pick<
      Cradle,
      | 'ledgerPosting'
      | 'ledgerRepository'
      | 'documentsRepository'
      | 'itemsRepository'
      | 'syncRepository'
    >,
    private readonly given: {
      /** Our GSTIN per warehouse (its own, else the company's). */
      gstins: ReadonlyMap<string, string | null>;
      companyGstin: string | undefined;
      rules: RuleSet;
    },
  ) {}

  get dispatches() {
    return this.deps.syncRepository;
  }
  get items() {
    return this.deps.itemsRepository;
  }
  get documents() {
    return this.deps.documentsRepository;
  }

  async party(
    type: PartyType,
    refId: string,
    name: string | null = null,
    gstin: string | null = null,
  ): Promise<string> {
    const key = `${type}:${refId}:${name ?? ''}:${gstin ?? ''}`;
    const id =
      this.parties.get(key) ??
      (await this.deps.ledgerPosting.party(this.tx, { type, refId, name, gstin }));
    this.parties.set(key, id);
    return id;
  }

  async partyName(partyId: string): Promise<string | null> {
    return (await this.deps.ledgerRepository.parties(this.tx, [partyId]))[0]?.name ?? null;
  }

  /** The CA's choice in force on a day. */
  rule(key: RuleKey, day: string): RuleValue {
    return ruleOn(this.given.rules, key, day);
  }

  doc(input: DocumentInput): Promise<DocumentRow> {
    return this.deps.documentsRepository.put(this.tx, input);
  }

  gstinOf(warehouseId: string | null): string {
    const own = warehouseId === null ? null : this.given.gstins.get(warehouseId);
    const gstin = own ?? this.given.companyGstin;
    if (gstin === undefined) throw new CannotPost('The warehouse has no GSTIN (Warehouses → edit)');
    return gstin;
  }

  post(...facts: Fact[]): void {
    for (const f of facts) this.facts.set(f.key, f);
  }

  async flush(): Promise<void> {
    await this.deps.ledgerPosting.post(this.tx, [...this.facts.values()]);
    this.facts.clear();
  }
}
