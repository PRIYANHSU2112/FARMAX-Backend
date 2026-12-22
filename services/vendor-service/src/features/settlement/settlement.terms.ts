import { isSuperAdmin } from '@farmx/common/auth';
import { ValidationError } from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import type { Page, TermRow } from './settlement.repository.js';
import { actorOf, assertVendor, atVersion, conflict, found, inStatus, pageOf, plain, samePerson } from './settlement.shared.js';

export interface TermInput {
  vendorId: string;
  scopeKey: string;
  basis: 'RATE' | 'COMMISSION';
  ratePaise?: number | null;
  commissionBps?: number | null;
  minFeePaise?: number | null;
  gstRateBps?: number | null;
  note?: string | null;
}
export type TermPatch = Partial<Omit<TermInput, 'vendorId' | 'scopeKey'>> & { expectedVersion: number };
export interface Decide {
  expectedVersion: number;
  note?: string | null;
}

const big = (v: number | null | undefined) => (v === undefined ? undefined : v === null ? null : BigInt(v));

/** RATE needs a rate; COMMISSION needs a commission %. */
const checkBasis = (t: { basis: string; ratePaise: bigint | null; commissionBps: number | null }): void => {
  if (t.basis === 'RATE' && t.ratePaise === null) throw new ValidationError([{ path: 'ratePaise', message: 'RATE terms need ratePaise' }]);
  if (t.basis === 'COMMISSION' && t.commissionBps === null)
    throw new ValidationError([{ path: 'commissionBps', message: 'COMMISSION terms need commissionBps' }]);
};

/**
 * Vendor terms (how a title event becomes a payable). DRAFT → PENDING_APPROVAL → ACTIVE (the old
 * ACTIVE one of the same vendor × scope becomes SUPERSEDED) | REJECTED. Never retroactive: a payable
 * keeps the term snapshot it was priced with. Maker `settlements.manage`, checker `settlements.approve` ≠ maker.
 */
export class SettlementTerms {
  constructor(private readonly deps: Pick<Cradle, 'settlementRepository' | 'runInTransaction' | 'auditService' | 'warehouseClient'>) {}

  /** D-79 P8: the term in force for a SKU (its own, else ALL) as liquidation simulation inputs. */
  async feeQuote(vendorId: string, variantId: string): Promise<{ basis: string; commissionBps: number | null; minFeePaise: number | null; ratePaise: number | null } | null> {
    const t = await this.deps.settlementRepository.termFor(vendorId, variantId);
    return t === null
      ? null
      : { basis: t.basis, commissionBps: t.commissionBps, minFeePaise: t.minFeePaise === null ? null : Number(t.minFeePaise), ratePaise: t.ratePaise === null ? null : Number(t.ratePaise) };
  }

  private get repo() {
    return this.deps.settlementRepository;
  }

  async list(q: Page & { vendorId?: string; status?: string }) {
    return pageOf(await this.repo.terms({ vendorId: q.vendorId, status: q.status === undefined ? undefined : [q.status] }, q), q.limit);
  }

  async get(id: string) {
    return plain(found(await this.repo.term(id), 'Vendor term'));
  }

  async create(c: Caller, input: TermInput) {
    const data = {
      vendorId: input.vendorId,
      scopeKey: input.scopeKey,
      basis: input.basis,
      ratePaise: big(input.ratePaise) ?? null,
      commissionBps: input.commissionBps ?? null,
      minFeePaise: big(input.minFeePaise) ?? null,
      gstRateBps: input.gstRateBps ?? null,
      note: input.note ?? null,
    };
    checkBasis(data);
    await assertVendor(this.deps.warehouseClient, input.vendorId);
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const row = await this.repo.createTerm(tx, { ...data, termNo: await this.repo.nextNo(tx, 'VT'), makerId: c.userId });
        await this.deps.auditService.record(tx, actorOf(c), { action: 'term.create', targetType: 'term', targetId: row.id, after: plain(row) });
        return plain(row);
      });
    } catch (err) {
      // vendor_terms_open_key: one DRAFT / PENDING_APPROVAL term per vendor × scope.
      if (isUniqueViolation(err)) throw conflict('DRAFT_EXISTS', 'This vendor and scope already has a draft or pending term');
      throw err;
    }
  }

  async patch(c: Caller, id: string, input: TermPatch) {
    return this.deps.runInTransaction(async (tx) => {
      const t = inStatus(atVersion(await this.lockRow(tx, id), input.expectedVersion, 'Vendor term'), ['DRAFT']);
      const next = {
        basis: input.basis ?? t.basis,
        ratePaise: input.ratePaise === undefined ? t.ratePaise : big(input.ratePaise) ?? null,
        commissionBps: input.commissionBps === undefined ? t.commissionBps : input.commissionBps,
        minFeePaise: input.minFeePaise === undefined ? t.minFeePaise : big(input.minFeePaise) ?? null,
        gstRateBps: input.gstRateBps === undefined ? t.gstRateBps : input.gstRateBps,
        note: input.note === undefined ? t.note : input.note,
      };
      checkBasis(next);
      const row = await this.repo.updateTerm(tx, id, next);
      await this.deps.auditService.record(tx, actorOf(c), { action: 'term.update', targetType: 'term', targetId: id, before: plain(t), after: plain(row) });
      return plain(row);
    });
  }

  submit(c: Caller, id: string, input: Decide) {
    return this.move(c, id, input, ['DRAFT'], 'term.submit', () => ({ status: 'PENDING_APPROVAL', submittedAt: new Date() }));
  }

  reject(c: Caller, id: string, input: Decide) {
    return this.move(c, id, input, ['PENDING_APPROVAL'], 'term.reject', (t) => {
      if (t.makerId === c.userId && !isSuperAdmin(c)) throw samePerson('Someone other than the maker must decide');
      return { status: 'REJECTED', decidedBy: c.userId, decidedAt: new Date(), decisionNote: input.note ?? null };
    });
  }

  /** Activates the term; the ACTIVE one of the same vendor × scope is superseded in the same tx. */
  approve(c: Caller, id: string, input: Decide) {
    return this.deps.runInTransaction(async (tx) => {
      const t = inStatus(atVersion(await this.lockRow(tx, id), input.expectedVersion, 'Vendor term'), ['PENDING_APPROVAL']);
      if (t.makerId === c.userId && !isSuperAdmin(c)) throw samePerson('Someone other than the maker must approve');
      const now = new Date();
      const current = await this.repo.activeTerm(tx, t.vendorId, t.scopeKey);
      if (current !== null) {
        await this.repo.lock(tx, 'term', current.id);
        await this.repo.updateTerm(tx, current.id, { status: 'SUPERSEDED', supersededAt: now });
        await this.deps.auditService.record(tx, actorOf(c), { action: 'term.supersede', targetType: 'term', targetId: current.id, after: { supersededBy: id } });
      }
      const row = await this.repo.updateTerm(tx, id, {
        status: 'ACTIVE',
        effectiveFrom: now,
        decidedBy: c.userId,
        decidedAt: now,
        decisionNote: input.note ?? null,
      });
      await this.deps.auditService.record(tx, actorOf(c), { action: 'term.approve', targetType: 'term', targetId: id, before: { status: t.status }, after: plain(row), reason: input.note ?? null });
      return plain(row);
    });
  }

  private move(c: Caller, id: string, input: Decide, from: readonly string[], action: string, change: (t: TermRow) => object) {
    return this.deps.runInTransaction(async (tx) => {
      const t = inStatus(atVersion(await this.lockRow(tx, id), input.expectedVersion, 'Vendor term'), from);
      const row = await this.repo.updateTerm(tx, id, change(t));
      await this.deps.auditService.record(tx, actorOf(c), {
        action,
        targetType: 'term',
        targetId: id,
        before: { status: t.status },
        after: { status: row.status },
        reason: input.note ?? null,
      });
      return plain(row);
    });
  }

  private async lockRow(tx: Tx, id: string) {
    return (await this.repo.lock(tx, 'term', id)) ? this.repo.term(id, tx) : null;
  }
}
