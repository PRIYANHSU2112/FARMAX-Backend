import { ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type {
  EventEnvelope,
  ShipmentStatusChangedV1,
  WarehouseTitleEventV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { UpstreamRefusal } from '../../adapters/internal-http.js';
import type { TitleFacts } from '../../adapters/warehouse-client.js';
import type { Caller } from '../../middleware/guards.js';
import { SYSTEM_ACTOR } from '../audit/index.js';
import {
  type Amounts,
  type TermBasis,
  gstBpsOf,
  price,
  reverse,
  split,
} from './settlement.pricing.js';
import type {
  JsonValue,
  Page,
  PayableRow,
  PayableUpdate,
  TermRow,
} from './settlement.repository.js';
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
  sourceType?: string;
}
interface Snapshot {
  facts: Facts;
  term?: Omit<TermBasis, 'ratePaise' | 'minFeePaise'> & {
    ratePaise: string | null;
    minFeePaise: string | null;
  };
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

const big = (v: string | null | undefined): bigint | null =>
  v === null || v === undefined ? null : BigInt(v);

/** Title passed before the goods reached the buyer: due only for the units delivered. */
const EARLY = new Set(['RESERVATION', 'DISPATCH']);
const waitsForDelivery = (t: {
  kind: string;
  shipmentId: string | null;
  titleTrigger: string | null;
}) => t.kind === 'TRANSFER' && t.shipmentId !== null && EARLY.has(t.titleTrigger ?? '');

/** The undelivered units of a title event (at most one part), once priced. */
const undueOf = (parts: readonly PayableRow[]) =>
  parts.find(
    (p) =>
      p.dueAt === null &&
      p.accruedAt !== null &&
      (p.status === 'ACCRUED' || p.status === 'ON_HOLD'),
  );

export interface QuoteLot {
  allocationId: string;
  vendorId: string;
  variantId: string;
  qty: number;
  unitPricePaise: number | null;
  gstRate: string | null;
}
export type QuoteResult = { allocationId: string } & (
  | ({ ok: true } & Record<'grossPaise' | 'commissionPaise' | 'gstPaise' | 'amountPaise', number>)
  | { ok: false; reason: string }
);
const moneyOf = (
  a: Pick<Amounts, 'grossPaise' | 'commissionPaise' | 'gstPaise' | 'amountPaise'>,
) => ({
  grossPaise: Number(a.grossPaise),
  commissionPaise: Number(a.commissionPaise),
  gstPaise: Number(a.gstPaise),
  amountPaise: Number(a.amountPaise),
});

type Outcome =
  | { kind: 'ACCRUED' | 'CLOSED'; amounts: Amounts; term: TermRow | null; basis: string | null }
  | { kind: 'WAIT'; reason: string }
  | { kind: 'HOLD'; reason: string };

/**
 * Payables: one per warehouse title event (TRANSFER pays, LOSS pays FarmX-borne loss, REVERSAL
 * takes back pro rata). PENDING_PRICING → ACCRUED → IN_RUN → SETTLED; ACCRUED ⇄ ON_HOLD.
 * D-84: a run takes a payable only once it is due (`dueAt`). LOSS and titles that pass at delivery or
 * later are due at once; a title that passed earlier is due for its delivered units, and the reversal
 * of a sale that was never due closes with it (both CLOSED), so no other payout pays for it.
 * The event only inserts the row; pricing reads the title facts over HTTP outside any transaction
 * (job per event + the 15-min sweep), then writes under a row lock and a status guard.
 */
export class SettlementPayables {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'settlementRepository'
      | 'runInTransaction'
      | 'auditService'
      | 'warehouseClient'
      | 'jobsRuntime'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.settlementRepository;
  }

  eventHandlers(): EventHandlerMap {
    const onTitle = async (event: EventEnvelope, tx: Tx) => {
      const d = event.data as WarehouseTitleEventV1;
      await this.repo.insertPayable(tx, {
        titleEventId: d.titleEventId,
        kind: d.kind,
        vendorId: d.vendorId,
      });
      // HTTP never runs in the inbox tx: a job prices it a moment after commit (sweep = net).
      await this.deps.jobsRuntime.schedule(
        { name: 'price-payable', data: { titleEventId: d.titleEventId } },
        new Date(Date.now() + 3_000),
        d.titleEventId,
      );
    };
    const onShipment = async (event: EventEnvelope, tx: Tx) => {
      const d = event.data as ShipmentStatusChangedV1;
      if (d.to !== 'DELIVERED' && d.to !== 'FULFILLED') return;
      // A payable priced later looks at the delivery itself, so none is missed here.
      for (const { titleEventId } of await this.repo.undue({ shipmentId: d.shipmentId }, 500, tx))
        await this.deps.jobsRuntime.schedule(
          { name: 'payable-due', data: { titleEventId } },
          new Date(Date.now() + 3_000),
          `${titleEventId}_${d.to}`,
        );
    };
    return {
      'warehouse.title_transferred.v1': onTitle,
      'warehouse.title_reversed.v1': onTitle,
      'shipment.status_changed.v1': onShipment,
    };
  }

  async list(
    q: Page & { vendorId?: string; status?: string; kind?: string; runId?: string; due?: boolean },
  ) {
    const rows = await this.repo.payables(
      {
        vendorId: q.vendorId,
        kind: q.kind,
        runId: q.runId,
        due: q.due,
        status: q.status === undefined ? undefined : [q.status],
      },
      q,
    );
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
    return rows.map((x) => ({
      warehouseId: x.warehouseId,
      amountPaise: Number(x.amountPaise),
      qty: x.qty,
    }));
  }

  /**
   * D-84: prices the vendor-owned lots of a shipment before it leaves and keeps the price for their
   * payables. A lot without a term or price is refused with its reason; the rest are still quoted.
   * Asked only for a shipment that is still in the warehouse, so no title has used the price yet.
   */
  async quote(lots: readonly QuoteLot[]): Promise<QuoteResult[]> {
    const out: QuoteResult[] = [];
    for (const l of lots) {
      const term = await this.repo.termFor(l.vendorId, l.variantId);
      const priced = price(
        {
          qty: l.qty,
          unitPricePaise: big(l.unitPricePaise?.toString()),
          skuGstBps: gstBpsOf(l.gstRate),
        },
        term,
      );
      if (!priced.ok || term === null) {
        out.push({
          allocationId: l.allocationId,
          ok: false,
          reason: priced.ok ? 'NO_TERM' : priced.reason,
        });
        continue;
      }
      const amounts = {
        unitPaise: priced.unitPaise,
        grossPaise: priced.grossPaise,
        commissionPaise: priced.commissionPaise,
        gstPaise: priced.gstPaise,
        amountPaise: priced.amountPaise,
        gstBps: priced.gstBps,
      };
      await this.deps.runInTransaction((tx) =>
        this.repo.putQuote(tx, {
          allocationId: l.allocationId,
          vendorId: l.vendorId,
          variantId: l.variantId,
          qty: l.qty,
          unitPricePaise: l.unitPricePaise,
          termId: term.id,
          basis: term.basis,
          ...amounts,
        }),
      );
      out.push({ allocationId: l.allocationId, ok: true, ...moneyOf(amounts) });
    }
    return out;
  }

  /** D-79 P7 internal read for the warehouse consignment view (≤ 100 batches of one vendor). */
  async settledUnits(
    vendorId: string,
    batchIds: readonly string[],
  ): Promise<{ batchId: string; settled: number }[]> {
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

  /**
   * Makes the delivered units of a title event due; the units still missing stay as their own undue
   * part (they come back, are lost or are confirmed later). The warehouse is read over HTTP first,
   * then everything is decided under the row locks, so a repeat or a parallel call changes nothing.
   */
  async dueByTitle(titleEventId: string): Promise<void> {
    if (undueOf(await this.repo.payableParts(titleEventId)) === undefined) return;
    const t = await this.deps.warehouseClient.titleEvent(titleEventId);
    const reached = waitsForDelivery(t) ? (t.delivered ?? null) : { qty: t.qty, at: t.occurredAt };
    const changed = await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockTitle(tx, titleEventId);
      const parts = await this.repo.payableParts(titleEventId, tx);
      const open = undueOf(parts);
      if (open === undefined) return true;
      const units =
        (reached?.qty ?? 0) - parts.reduce((n, p) => n + (p.dueAt === null ? 0 : p.qty), 0);
      if (reached === null || units <= 0) return false;
      const dueAt = new Date(reached.at);
      let after: PayableUpdate = { dueAt };
      if (units < open.qty) {
        const { part, rest } = split(open, units);
        await this.repo.insertRest(tx, open, { qty: open.qty - units, ...rest });
        after = { dueAt, qty: units, ...part };
      }
      await this.repo.updatePayable(tx, open.id, after);
      await this.deps.auditService.record(tx, SYSTEM_ACTOR, {
        action: 'payable.due',
        targetType: 'payable',
        targetId: open.id,
        before: { qty: open.qty, amountPaise: open.amountPaise },
        after,
      });
      return true;
    });
    if (!changed) await this.repo.touchUndue(titleEventId);
  }

  /** Safety net of the delivery event: undue payables nobody looked at for 6 hours, oldest first. */
  async dueSweep(): Promise<number> {
    const rows = await this.repo.undue({ before: new Date(Date.now() - 6 * 3_600_000) }, 200);
    for (const { titleEventId } of rows)
      try {
        await this.dueByTitle(titleEventId);
      } catch (err) {
        this.deps.logger.warn({ err, titleEventId }, 'payable delivery check failed');
        // The warehouse is down: the next sweep goes on. A refused title goes to the back of the queue.
        if (!(err instanceof UpstreamRefusal)) break;
        await this.repo.touchUndue(titleEventId);
      }
    return rows.length;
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
          await this.repo.updatePayable(tx, id, {
            attempts: { increment: 1 },
            lastError: (err instanceof Error ? err.message : String(err)).slice(0, 300),
          });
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
          sourceType: t.sourceType,
        },
      };
      columns = {
        warehouseId: t.warehouseId,
        variantId: t.variantId,
        batchId: t.batchId,
        orderId: t.orderId,
        shipmentId: t.shipmentId,
        refNo: t.refNo,
        reversesTitleId: t.reversesId,
        qty: t.qty,
        occurredAt: new Date(t.occurredAt),
        sourceId: t.sourceId,
      };
    }
    const row = { ...p, ...(columns as Partial<PayableRow>) };
    const sale = row.kind === 'REVERSAL' ? row.reversesTitleId : null;
    // A return of delivered goods can arrive before their delivery was noticed here.
    if (sale !== null) await this.dueByTitle(sale);
    const facts = snap;
    await this.deps.runInTransaction(async (tx) => {
      // The sale is locked first: its due date and its reversal are never decided at the same time.
      if (sale !== null) await this.repo.lockTitle(tx, sale);
      if (!(await this.repo.lock(tx, 'payable', id))) return;
      const cur = await this.repo.payable(id, tx);
      if (cur?.status !== 'PENDING_PRICING') return;
      const outcome = await this.outcome(row, facts, null, tx);
      await this.repo.updatePayable(tx, id, { ...columns, ...this.apply(row, outcome, facts) });
      if (outcome.kind === 'HOLD')
        await this.deps.auditService.record(tx, SYSTEM_ACTOR, {
          action: 'payable.hold',
          targetType: 'payable',
          targetId: id,
          reason: outcome.reason,
        });
      if (outcome.kind === 'CLOSED' && sale !== null) await this.closeSale(tx, sale, id);
    });
    if (waitsForDelivery({ ...row, titleTrigger: snap.facts.titleTrigger }))
      await this.dueByTitle(p.titleEventId);
  }

  /** The goods came back before anything was due: the sale and its reversal close, neither is ever paid. */
  private async closeSale(tx: Tx, saleTitleId: string, reversalId: string): Promise<void> {
    const sale = await this.repo.payableByTitle(saleTitleId, tx);
    if (sale === null) return;
    await this.repo.updatePayable(tx, sale.id, {
      status: 'CLOSED',
      prevStatus: null,
      holdReason: null,
    });
    for (const targetId of [sale.id, reversalId])
      await this.deps.auditService.record(tx, SYSTEM_ACTOR, {
        action: 'payable.close',
        targetType: 'payable',
        targetId,
        after: { status: 'CLOSED', saleId: sale.id, reversalId },
        reason: 'Goods came back before delivery',
      });
  }

  /** ACCRUED → ON_HOLD (a discrepancy): kept out of runs until released. */
  async hold(c: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    return this.deps.runInTransaction(async (tx) => {
      const p = inStatus(atVersion(await this.lockRow(tx, id), input.expectedVersion, 'Payable'), [
        'ACCRUED',
      ]);
      const row = await this.repo.updatePayable(tx, id, {
        status: 'ON_HOLD',
        prevStatus: p.status,
        holdReason: input.reason,
      });
      await this.deps.auditService.record(tx, actorOf(c), {
        action: 'payable.hold',
        targetType: 'payable',
        targetId: id,
        before: { status: p.status },
        after: { status: 'ON_HOLD' },
        reason: input.reason,
      });
      return plain(row);
    });
  }

  /**
   * ON_HOLD → back. A payable that was never priced (NO_PRICE / NO_RATE) is priced now with the
   * `unitPricePaise` given, else it goes back to PENDING_PRICING for the sweep (e.g. after a term fix).
   */
  async release(
    c: Caller,
    id: string,
    input: { expectedVersion: number; reason: string; unitPricePaise?: number },
  ) {
    const released = await this.deps.runInTransaction(async (tx) => {
      const p = inStatus(atVersion(await this.lockRow(tx, id), input.expectedVersion, 'Payable'), [
        'ON_HOLD',
      ]);
      let change: PayableUpdate = {
        status: p.prevStatus ?? 'ACCRUED',
        prevStatus: null,
        holdReason: null,
      };
      if (p.prevStatus === 'PENDING_PRICING') {
        const snap = snapshotOf(p);
        if (input.unitPricePaise !== undefined && snap !== null) {
          const manual = BigInt(input.unitPricePaise);
          const outcome = await this.outcome(p, snap, manual, tx);
          if ('reason' in outcome)
            throw new ValidationError([
              { path: 'unitPricePaise', message: `Cannot price this payable: ${outcome.reason}` },
            ]);
          change = {
            ...this.apply(p, outcome, { ...snap, manualUnitPaise: manual.toString() }),
            prevStatus: null,
            holdReason: null,
          };
        } else
          change = {
            status: 'PENDING_PRICING',
            prevStatus: null,
            holdReason: null,
            lastError: null,
          };
      } else if (input.unitPricePaise !== undefined)
        throw new ValidationError([
          { path: 'unitPricePaise', message: 'Only a payable that was never priced takes a price' },
        ]);
      const row = await this.repo.updatePayable(tx, id, change);
      if (row.status === 'CLOSED' && p.reversesTitleId !== null)
        await this.closeSale(tx, p.reversesTitleId, id);
      await this.deps.auditService.record(tx, actorOf(c), {
        action: 'payable.release',
        targetType: 'payable',
        targetId: id,
        before: { status: p.status },
        after: {
          status: row.status,
          amountPaise: row.amountPaise,
          unitPricePaise: input.unitPricePaise ?? null,
        },
        reason: input.reason,
      });
      return row;
    });
    if (released.status !== 'ACCRUED' || released.dueAt !== null) return plain(released);
    // Priced only now: it may have been delivered meanwhile (warehouse down = the sweep looks again).
    await this.dueByTitle(released.titleEventId).catch((err: unknown) => {
      this.deps.logger.warn({ err, payableId: id }, 'payable delivery check failed');
    });
    return plain(found(await this.repo.payable(id), 'Payable'));
  }

  /** The price of a payable from its facts and the term in force (or the original payable). */
  private async outcome(
    p: PayableRow,
    snap: Snapshot,
    manualUnit: bigint | null,
    tx?: Tx,
  ): Promise<Outcome> {
    if (p.kind === 'REVERSAL' && p.reversesTitleId !== null) {
      const orig = await this.repo.payableByTitle(p.reversesTitleId, tx);
      const early = EARLY.has(snap.facts.titleTrigger ?? '');
      if (orig?.status === 'PENDING_PRICING' || (orig === null && early))
        return { kind: 'WAIT', reason: 'ORIGINAL_PENDING' };
      const neverDue = orig !== null && orig.dueAt === null;
      if (neverDue && snap.facts.sourceType === 'RETURN')
        return { kind: 'WAIT', reason: 'ORIGINAL_NOT_DUE' };
      if (orig !== null && (neverDue || orig.accruedAt !== null)) {
        const term = orig.termId === null ? null : await this.repo.term(orig.termId, tx);
        return {
          kind: neverDue ? 'CLOSED' : 'ACCRUED',
          amounts: reverse(orig, p.qty),
          term,
          basis: orig.basis,
        };
      }
    }
    // D-84: the price fixed when the shipment was ready is the price of the purchase in the books.
    const quote =
      p.kind === 'TRANSFER' && p.sourceId !== null && manualUnit === null
        ? await this.repo.quote(p.sourceId, tx)
        : null;
    if (quote?.qty === p.qty)
      return {
        kind: 'ACCRUED',
        amounts: quote,
        term: await this.repo.term(quote.termId, tx),
        basis: quote.basis,
      };
    const term = await this.repo.termFor(p.vendorId, p.variantId, tx);
    const unit =
      manualUnit ?? big(p.kind === 'LOSS' ? snap.facts.listPricePaise : snap.facts.unitPricePaise);
    const priced = price(
      { qty: p.qty, unitPricePaise: unit, skuGstBps: gstBpsOf(snap.facts.gstRate) },
      term,
    );
    if (!priced.ok)
      return priced.reason === 'NO_TERM'
        ? { kind: 'WAIT', reason: 'NO_TERM' }
        : { kind: 'HOLD', reason: priced.reason };
    // A REVERSAL whose original payable is unknown (event before vendor-service): the term, negated.
    const amounts =
      p.kind === 'REVERSAL'
        ? {
            ...priced,
            grossPaise: -priced.grossPaise,
            commissionPaise: -priced.commissionPaise,
            gstPaise: -priced.gstPaise,
            amountPaise: -priced.amountPaise,
          }
        : priced;
    return { kind: 'ACCRUED', amounts, term, basis: term?.basis ?? null };
  }

  private apply(p: PayableRow, o: Outcome, snap: Snapshot): PayableUpdate {
    if (o.kind === 'WAIT')
      return { basisSnapshot: snap as unknown as JsonValue, lastError: o.reason };
    if (o.kind === 'HOLD')
      return {
        basisSnapshot: snap as unknown as JsonValue,
        status: 'ON_HOLD',
        prevStatus: 'PENDING_PRICING',
        holdReason: o.reason,
        lastError: o.reason,
      };
    const a = o.amounts;
    const waits =
      o.kind === 'CLOSED' || waitsForDelivery({ ...p, titleTrigger: snap.facts.titleTrigger });
    return {
      status: o.kind,
      accruedAt: new Date(),
      dueAt: p.dueAt ?? (waits ? null : (p.occurredAt ?? new Date())),
      termId: o.term?.id ?? null,
      basis: o.basis,
      unitPaise: a.unitPaise,
      grossPaise: a.grossPaise,
      commissionPaise: a.commissionPaise,
      gstPaise: a.gstPaise,
      amountPaise: a.amountPaise,
      lastError: null,
      basisSnapshot: {
        ...snap,
        ...(o.term === null ? {} : { term: termSnap(o.term) }),
        gstBps: a.gstBps,
      } as unknown as JsonValue,
    };
  }

  private async lockRow(tx: Tx, id: string) {
    return (await this.repo.lock(tx, 'payable', id)) ? this.repo.payable(id, tx) : null;
  }
}
