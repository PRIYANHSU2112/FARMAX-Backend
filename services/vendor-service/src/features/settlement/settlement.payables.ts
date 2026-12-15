import { ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { EventEnvelope, WarehouseTitleEventV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import type { TitleFacts } from '../../adapters/warehouse-client.js';
import type { Caller } from '../../middleware/guards.js';
import { SYSTEM_ACTOR } from '../audit/index.js';
import { type Amounts, type TermBasis, gstBpsOf, price, reverse } from './settlement.pricing.js';
import type { JsonValue, Page, PayableRow, PayableUpdate, TermRow } from './settlement.repository.js';
import { actorOf, atVersion, found, inStatus, pageOf, plain } from './settlement.shared.js';

/** Title facts kept on the payable after the first read (retries price without HTTP). */
interface Facts {
  unitPricePaise: string | null;
  listPricePaise: string | null;
  gstRate: string | null;
  sku: string | null;
  productName: string | null;
  ruleId: string | null;
  titleTrigger: string | null;
}
interface Snapshot {
  facts: Facts;
  term?: Omit<TermBasis, 'ratePaise' | 'minFeePaise'> & { ratePaise: string | null; minFeePaise: string | null };
  gstBps?: number;
  manualUnitPaise?: string;
}

const snapshotOf = (p: PayableRow): Snapshot | null => (p.basisSnapshot as Snapshot | null) ?? null;

const termSnap = (t: TermRow): NonNullable<Snapshot['term']> => ({
  id: t.id,
  version: t.version,
  termNo: t.termNo,
  basis: t.basis,
  ratePaise: t.ratePaise?.toString() ?? null,
  commissionBps: t.commissionBps,
  minFeePaise: t.minFeePaise?.toString() ?? null,
  gstRateBps: t.gstRateBps,
});

const big = (v: string | null | undefined): bigint | null => (v === null || v === undefined ? null : BigInt(v));

type Outcome =
  | { kind: 'ACCRUED'; amounts: Amounts; term: TermRow | null; basis: string | null }
  | { kind: 'WAIT'; reason: string }
  | { kind: 'HOLD'; reason: string };

/**
 * Payables: one per warehouse title event (TRANSFER pays, LOSS pays FarmX-borne loss, REVERSAL
 * takes back pro rata). PENDING_PRICING → ACCRUED → IN_RUN → SETTLED; ACCRUED ⇄ ON_HOLD.
 * The event only inserts the row; pricing reads the title facts over HTTP outside any transaction
 * (job per event + the 15-min sweep), then writes under a row lock and a status guard.
 */
export class SettlementPayables {
  constructor(
    private readonly deps: Pick<Cradle, 'settlementRepository' | 'runInTransaction' | 'auditService' | 'warehouseClient' | 'jobsRuntime' | 'logger'>,
  ) {}

  private get repo() {
    return this.deps.settlementRepository;
  }

  eventHandlers(): EventHandlerMap {
    const onTitle = async (event: EventEnvelope, tx: Tx) => {
      const d = event.data as WarehouseTitleEventV1;
      await this.repo.insertPayable(tx, { titleEventId: d.titleEventId, kind: d.kind, vendorId: d.vendorId });
      // HTTP never runs in the inbox tx: a job prices it a moment after commit (sweep = net).
      await this.deps.jobsRuntime.schedule({ name: 'price-payable', data: { titleEventId: d.titleEventId } }, new Date(Date.now() + 3_000), d.titleEventId);
    };
    return { 'warehouse.title_transferred.v1': onTitle, 'warehouse.title_reversed.v1': onTitle };
  }

  async list(q: Page & { vendorId?: string; status?: string; kind?: string; runId?: string }) {
    const rows = await this.repo.payables({ vendorId: q.vendorId, kind: q.kind, runId: q.runId, status: q.status === undefined ? undefined : [q.status] }, q);
    return pageOf(rows, q.limit);
  }

  async get(id: string) {
    const p = found(await this.repo.payable(id), 'Payable');
    return { ...plain(p), history: await this.deps.auditService.history(id) };
  }

  async priceByTitle(titleEventId: string): Promise<void> {
    const p = await this.repo.payableByTitle(titleEventId);
    if (p !== null) await this.price(p.id);
  }

  /** FarmX-borne SOR / JIT loss per warehouse (D-76 K5 #50, internal read). */
  async lossTotals(from: Date, to: Date) {
    const rows = await this.repo.lossTotals(from, to);
    return rows.map((x) => ({ warehouseId: x.warehouseId, amountPaise: Number(x.amountPaise), qty: x.qty }));
  }

  /** D-79 P7 internal read for the warehouse consignment view (≤ 100 batches of one vendor). */
  async settledUnits(vendorId: string, batchIds: readonly string[]): Promise<{ batchId: string; settled: number }[]> {
    return batchIds.length === 0 ? [] : this.repo.settledUnits(vendorId, batchIds);
  }

  /** Stuck PENDING_PRICING rows (lost job, missing term, warehouse down), oldest first. */
  async pricingSweep(): Promise<number> {
    const due = await this.repo.pricingDue(200);
    for (const { id } of due)
      await this.price(id).catch((err: unknown) => {
        this.deps.logger.warn({ err, payableId: id }, 'payable pricing failed');
      });
    return due.length;
  }

  /** Prices one PENDING_PRICING payable (idempotent: any other status is a no-op). */
  async price(id: string): Promise<void> {
    const p = await this.repo.payable(id);
    if (p?.status !== 'PENDING_PRICING') return;
    let snap = snapshotOf(p);
    let columns: PayableUpdate = {};
    if (snap === null) {
      let t: TitleFacts;
      try {
        t = await this.deps.warehouseClient.titleEvent(p.titleEventId);
      } catch (err) {
        await this.deps.runInTransaction(async (tx) => {
          await this.repo.updatePayable(tx, id, { attempts: { increment: 1 }, lastError: (err instanceof Error ? err.message : String(err)).slice(0, 300) });
        });
        return;
      }
      snap = {
        facts: {
          unitPricePaise: t.unitPricePaise,
          listPricePaise: t.listPricePaise,
          gstRate: t.gstRate,
          sku: t.sku,
          productName: t.productName,
          ruleId: t.ruleId,
          titleTrigger: t.titleTrigger,
        },
      };
      columns = {
        warehouseId: t.warehouseId,
        variantId: t.variantId,
        batchId: t.batchId,
        orderId: t.orderId,
        refNo: t.refNo,
        reversesTitleId: t.reversesId,
        qty: t.qty,
        occurredAt: new Date(t.occurredAt),
      };
    }
    const row = { ...p, ...(columns as Partial<PayableRow>) };
    const outcome = await this.outcome(row, snap, null);
    await this.deps.runInTransaction(async (tx) => {
      if (!(await this.repo.lock(tx, 'payable', id))) return;
      const cur = await this.repo.payable(id, tx);
      if (cur?.status !== 'PENDING_PRICING') return;
      await this.repo.updatePayable(tx, id, { ...columns, ...this.apply(outcome, snap) });
      if (outcome.kind === 'HOLD')
        await this.deps.auditService.record(tx, SYSTEM_ACTOR, { action: 'payable.hold', targetType: 'payable', targetId: id, reason: outcome.reason });
    });
  }

  /** ACCRUED → ON_HOLD (a discrepancy): kept out of runs until released. */
  async hold(c: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    return this.deps.runInTransaction(async (tx) => {
      const p = inStatus(atVersion(await this.lockRow(tx, id), input.expectedVersion, 'Payable'), ['ACCRUED']);
      const row = await this.repo.updatePayable(tx, id, { status: 'ON_HOLD', prevStatus: p.status, holdReason: input.reason });
      await this.deps.auditService.record(tx, actorOf(c), { action: 'payable.hold', targetType: 'payable', targetId: id, before: { status: p.status }, after: { status: 'ON_HOLD' }, reason: input.reason });
      return plain(row);
    });
  }

  /**
   * ON_HOLD → back. A payable that was never priced (NO_PRICE / NO_RATE) is priced now with the
   * `unitPricePaise` given, else it goes back to PENDING_PRICING for the sweep (e.g. after a term fix).
   */
  async release(c: Caller, id: string, input: { expectedVersion: number; reason: string; unitPricePaise?: number }) {
    return this.deps.runInTransaction(async (tx) => {
      const p = inStatus(atVersion(await this.lockRow(tx, id), input.expectedVersion, 'Payable'), ['ON_HOLD']);
      let change: PayableUpdate = { status: p.prevStatus ?? 'ACCRUED', prevStatus: null, holdReason: null };
      if (p.prevStatus === 'PENDING_PRICING') {
        const snap = snapshotOf(p);
        if (input.unitPricePaise !== undefined && snap !== null) {
          const manual = BigInt(input.unitPricePaise);
          const outcome = await this.outcome(p, snap, manual, tx);
          if (outcome.kind !== 'ACCRUED')
            throw new ValidationError([{ path: 'unitPricePaise', message: `Cannot price this payable: ${outcome.reason}` }]);
          change = { ...this.apply(outcome, { ...snap, manualUnitPaise: manual.toString() }), prevStatus: null, holdReason: null };
        } else change = { status: 'PENDING_PRICING', prevStatus: null, holdReason: null, lastError: null };
      } else if (input.unitPricePaise !== undefined)
        throw new ValidationError([{ path: 'unitPricePaise', message: 'Only a payable that was never priced takes a price' }]);
      const row = await this.repo.updatePayable(tx, id, change);
      await this.deps.auditService.record(tx, actorOf(c), {
        action: 'payable.release',
        targetType: 'payable',
        targetId: id,
        before: { status: p.status },
        after: { status: row.status, amountPaise: row.amountPaise, unitPricePaise: input.unitPricePaise ?? null },
        reason: input.reason,
      });
      return plain(row);
    });
  }

  /** The price of a payable from its facts and the term in force (or the original payable). */
  private async outcome(p: PayableRow, snap: Snapshot, manualUnit: bigint | null, tx?: Tx): Promise<Outcome> {
    if (p.kind === 'REVERSAL' && p.reversesTitleId !== null) {
      const orig = await this.repo.payableByTitle(p.reversesTitleId, tx);
      if (orig?.status === 'PENDING_PRICING') return { kind: 'WAIT', reason: 'ORIGINAL_PENDING' };
      if (orig !== null && orig.accruedAt !== null) {
        const term = orig.termId === null ? null : await this.repo.term(orig.termId, tx);
        return { kind: 'ACCRUED', amounts: reverse(orig, p.qty), term, basis: orig.basis };
      }
    }
    const term = await this.repo.termFor(p.vendorId, p.variantId, tx);
    const unit = manualUnit ?? big(p.kind === 'LOSS' ? snap.facts.listPricePaise : snap.facts.unitPricePaise);
    const priced = price({ qty: p.qty, unitPricePaise: unit, skuGstBps: gstBpsOf(snap.facts.gstRate) }, term);
    if (!priced.ok) return priced.reason === 'NO_TERM' ? { kind: 'WAIT', reason: 'NO_TERM' } : { kind: 'HOLD', reason: priced.reason };
    // A REVERSAL whose original payable is unknown (event before vendor-service): the term, negated.
    const amounts =
      p.kind === 'REVERSAL'
        ? { ...priced, grossPaise: -priced.grossPaise, commissionPaise: -priced.commissionPaise, gstPaise: -priced.gstPaise, amountPaise: -priced.amountPaise }
        : priced;
    return { kind: 'ACCRUED', amounts, term, basis: term?.basis ?? null };
  }

  private apply(o: Outcome, snap: Snapshot): PayableUpdate {
    if (o.kind === 'WAIT') return { basisSnapshot: snap as unknown as JsonValue, lastError: o.reason };
    if (o.kind === 'HOLD')
      return { basisSnapshot: snap as unknown as JsonValue, status: 'ON_HOLD', prevStatus: 'PENDING_PRICING', holdReason: o.reason, lastError: o.reason };
    const a = o.amounts;
    return {
      status: 'ACCRUED',
      accruedAt: new Date(),
      termId: o.term?.id ?? null,
      basis: o.basis,
      unitPaise: a.unitPaise,
      grossPaise: a.grossPaise,
      commissionPaise: a.commissionPaise,
      gstPaise: a.gstPaise,
      amountPaise: a.amountPaise,
      lastError: null,
      basisSnapshot: { ...snap, ...(o.term === null ? {} : { term: termSnap(o.term) }), gstBps: a.gstBps } as unknown as JsonValue,
    };
  }

  private async lockRow(tx: Tx, id: string) {
    return (await this.repo.lock(tx, 'payable', id)) ? this.repo.payable(id, tx) : null;
  }
}
