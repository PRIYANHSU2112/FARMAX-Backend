import { ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type {
  EventEnvelope,
  ShipmentStatusChangedV1,
  WarehouseTitleEventV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { TdsRule } from '../../adapters/accounting-client.js';
import { istAt, istDay } from '../../adapters/clock.js';
import type { EventHandlerMap } from '../../adapters/events.js';
import { UpstreamRefusal } from '../../adapters/internal-http.js';
import type { TitleFacts } from '../../adapters/warehouse-client.js';
import type { Caller } from '../../middleware/guards.js';
import { SYSTEM_ACTOR } from '../audit/index.js';
import {
  type Amounts,
  type TermBasis,
  divRound,
  fyStart,
  gstBpsOf,
  price,
  reverse,
  split,
  tdsOn,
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
  /** D-84, for all units: offers this vendor pays for, and the membership saving FarmX pays for. */
  vendorDiscountPaise?: string;
  farmxDiscountPaise?: string;
  hsnCode?: string | null;
  warehouseGstin?: string | null;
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

/** Title events about units of an earlier sale. */
const ofSale = (kind: string) => kind === 'REVERSAL' || kind === 'KEPT';

export interface QuoteLot {
  allocationId: string;
  vendorId: string;
  variantId: string;
  qty: number;
  unitPricePaise: number | null;
  vendorDiscountPaise: number;
  farmxDiscountPaise: number;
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

/**
 * D-84: how the GST part of a payable is paid. WAITING = held until the vendor's invoice matches the
 * daily bill; WITH_VALUE = priced before daily bills existed.
 */
export const gstStatusOf = (
  p: Pick<PayableRow, 'status' | 'gstPaise' | 'billId' | 'gstRunId' | 'gstReleasedAt'>,
): 'NONE' | 'WITH_VALUE' | 'WAITING' | 'RELEASED' | 'IN_PAYOUT' =>
  p.gstPaise === 0n || p.status === 'CLOSED'
    ? 'NONE'
    : p.billId === null
      ? 'WITH_VALUE'
      : p.gstRunId !== null
        ? 'IN_PAYOUT'
        : p.gstReleasedAt !== null
          ? 'RELEASED'
          : 'WAITING';

/** A loss the vendor does not bear: what the units cost FarmX; the vendor's money does not change. */
const costOf = (back: Amounts): Amounts => ({
  ...back,
  grossPaise: -back.grossPaise,
  commissionPaise: -back.commissionPaise,
  gstPaise: -back.gstPaise,
  amountPaise: 0n,
});

type Outcome =
  | {
      kind: 'ACCRUED' | 'CLOSED';
      amounts: Amounts;
      term: TermRow | null;
      basis: string | null;
      /** REVERSAL, KEPT: the units of the sale it is about. */
      sale?: PayableRow;
    }
  | { kind: 'WAIT'; reason: string }
  | { kind: 'HOLD'; reason: string };

/**
 * Payables: one per warehouse title event (TRANSFER pays, LOSS pays FarmX-borne loss, REVERSAL
 * takes back pro rata). PENDING_PRICING → ACCRUED → IN_RUN → SETTLED; ACCRUED ⇄ ON_HOLD.
 * D-84: a run takes a payable only once it is due (`dueAt`). LOSS and titles that pass at delivery or
 * later are due at once; a title that passed earlier is due for its delivered units. Units that never
 * got there: a reversal closes with them (both CLOSED), so no other payout pays for it; when FarmX or
 * the carrier lost them (KEPT) they are due from that decision, and the KEPT row itself moves no
 * money: it only tells the books what the loss cost.
 * Pricing also puts the units on the vendor's daily bill; their GST waits for the vendor's invoice.
 * The event only inserts the row; pricing reads the title facts over HTTP outside any transaction
 * (job per event + the 15-min sweep), then writes under a row lock and a status guard.
 */
export class SettlementPayables {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'settlementRepository'
      | 'settlementBills'
      | 'runInTransaction'
      | 'auditService'
      | 'warehouseClient'
      | 'accountingClient'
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
    const gst = new Map(rows.map((r) => [r.id, gstStatusOf(r)]));
    const p = pageOf(rows, q.limit);
    return { ...p, items: p.items.map((r) => ({ ...r, gstStatus: gst.get(r.id) ?? 'NONE' })) };
  }

  async get(id: string) {
    const p = found(await this.repo.payable(id), 'Payable');
    return {
      ...plain(p),
      gstStatus: gstStatusOf(p),
      history: await this.deps.auditService.history(id),
    };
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
          vendorDiscountPaise: BigInt(l.vendorDiscountPaise),
          farmxDiscountPaise: BigInt(l.farmxDiscountPaise),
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
      await this.makeDue(tx, open, units, dueAt);
      return true;
    });
    if (!changed) await this.repo.touchUndue(titleEventId);
  }

  /** Cuts `units` out of an undue payable; the others stay undue as a part of their own. */
  private async cut(tx: Tx, open: PayableRow, units: number): Promise<PayableUpdate> {
    if (units >= open.qty) return {};
    const { part, rest } = split(open, units);
    const tds =
      open.tdsPaise === null ? null : divRound(open.tdsPaise * BigInt(units), BigInt(open.qty));
    await this.repo.insertRest(tx, open, {
      qty: open.qty - units,
      ...rest,
      tdsPaise: tds === null ? null : (open.tdsPaise ?? 0n) - tds,
    });
    return { qty: units, ...part, tdsPaise: tds };
  }

  private async makeDue(
    tx: Tx,
    open: PayableRow,
    units: number,
    dueAt: Date,
    reason?: string,
  ): Promise<void> {
    const after = { dueAt, ...(await this.cut(tx, open, units)) };
    await this.repo.updatePayable(tx, open.id, after);
    await this.deps.auditService.record(tx, SYSTEM_ACTOR, {
      action: 'payable.due',
      targetType: 'payable',
      targetId: open.id,
      before: { qty: open.qty, amountPaise: open.amountPaise },
      after,
      reason,
    });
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
          vendorDiscountPaise: t.vendorDiscountPaise ?? '0',
          farmxDiscountPaise: t.farmxDiscountPaise ?? '0',
          hsnCode: t.hsnCode ?? null,
          warehouseGstin: t.warehouseGstin ?? null,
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
        borneBy: t.borneBy ?? null,
      };
    }
    const row = { ...p, ...(columns as Partial<PayableRow>) };
    const sale = ofSale(row.kind) ? row.reversesTitleId : null;
    // Returned or lost units can arrive before the delivery of the others was noticed here.
    if (sale !== null) await this.dueByTitle(sale);
    const facts = snap;
    const tds = await this.deps.accountingClient.tds(istDay());
    await this.deps.runInTransaction(async (tx) => {
      // The sale is locked first: its due date and what came back of it are never decided at once.
      if (sale !== null) await this.repo.lockTitle(tx, sale);
      if (!(await this.repo.lock(tx, 'payable', id))) return;
      const cur = await this.repo.payable(id, tx);
      if (cur?.status !== 'PENDING_PRICING') return;
      const outcome = await this.outcome(row, facts, null, tx);
      await this.repo.updatePayable(tx, id, {
        ...columns,
        ...this.apply(row, outcome, facts),
        ...(await this.book(tx, row, outcome, facts, tds)),
      });
      if (outcome.kind === 'HOLD')
        await this.deps.auditService.record(tx, SYSTEM_ACTOR, {
          action: 'payable.hold',
          targetType: 'payable',
          targetId: id,
          reason: outcome.reason,
        });
      await this.settleSale(tx, row, outcome);
    });
    if (waitsForDelivery({ ...row, titleTrigger: snap.facts.titleTrigger }))
      await this.dueByTitle(p.titleEventId);
  }

  /**
   * What a reversal or a loss does to units of its sale that were never due. Reversed: as many units of
   * the sale close with it, neither is ever paid. Kept by the vendor (FarmX or the carrier lost them, or
   * the buyer has them after all): they are due from that decision. A reversal of more units than are
   * left undue is a deduction, so the units it takes back must be due as well.
   */
  private async settleSale(tx: Tx, p: PayableRow, o: Outcome): Promise<void> {
    if (o.kind === 'WAIT' || o.kind === 'HOLD') return;
    const open = o.sale;
    if (open?.dueAt !== null || open.status === 'CLOSED') return;
    if (p.kind === 'KEPT' || o.kind === 'ACCRUED') {
      const reason = p.borneBy === 'BUYER' ? 'Delivered after all' : 'Loss not borne by the vendor';
      await this.makeDue(
        tx,
        open,
        p.qty,
        p.occurredAt ?? new Date(),
        p.kind === 'KEPT' ? reason : undefined,
      );
      return;
    }
    await this.repo.updatePayable(tx, open.id, {
      ...(await this.cut(tx, open, p.qty)),
      status: 'CLOSED',
      prevStatus: null,
      holdReason: null,
      gstReleasedAt: null,
    });
    for (const targetId of [open.id, p.id])
      await this.deps.auditService.record(tx, SYSTEM_ACTOR, {
        action: 'payable.close',
        targetType: 'payable',
        targetId,
        after: { status: 'CLOSED', qty: p.qty, saleId: open.id, reversalId: p.id },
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
    const tds =
      input.unitPricePaise === undefined ? null : await this.deps.accountingClient.tds(istDay());
    const released = await this.deps.runInTransaction(async (tx) => {
      // Same lock order as pricing: the sale first, then what came back of it.
      const saleTitleId = (await this.repo.payable(id, tx))?.reversesTitleId ?? null;
      if (saleTitleId !== null) await this.repo.lockTitle(tx, saleTitleId);
      const p = inStatus(atVersion(await this.lockRow(tx, id), input.expectedVersion, 'Payable'), [
        'ON_HOLD',
      ]);
      let priced: Outcome | null = null;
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
          priced = outcome;
          change = {
            ...this.apply(p, outcome, { ...snap, manualUnitPaise: manual.toString() }),
            ...(await this.book(tx, p, outcome, snap, tds)),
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
      if (priced !== null) await this.settleSale(tx, p, priced);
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
    const kept = p.kind === 'KEPT';
    if (ofSale(p.kind) && p.reversesTitleId !== null) {
      const parts = await this.repo.payableParts(p.reversesTitleId, tx);
      const first = parts[0];
      if (
        first?.status === 'PENDING_PRICING' ||
        (first === undefined && EARLY.has(snap.facts.titleTrigger ?? ''))
      )
        return { kind: 'WAIT', reason: 'ORIGINAL_PENDING' };
      // Units the buyer had come off the due part, units that never got there off the undue one.
      const undue = parts.find((x) => x.dueAt === null && x.status !== 'CLOSED');
      const due = parts.find((x) => x.dueAt !== null);
      const delivered = snap.facts.sourceType === 'RETURN';
      if (delivered && due === undefined && first !== undefined)
        return { kind: 'WAIT', reason: 'ORIGINAL_NOT_DUE' };
      const sale = delivered ? due : (undue ?? due ?? first);
      // Held without a price: the books need the cost of what was lost, a deduction needs its amount.
      if (sale?.accruedAt === null && (kept || p.qty > sale.qty))
        return { kind: 'WAIT', reason: 'ORIGINAL_PENDING' };
      if (sale !== undefined && (sale.accruedAt !== null || sale.dueAt === null)) {
        const back = reverse(sale, p.qty);
        const closed = kept || (sale.dueAt === null && p.qty <= sale.qty);
        return {
          kind: closed ? 'CLOSED' : 'ACCRUED',
          amounts: { ...(kept ? costOf(back) : back), gstBps: snapshotOf(sale)?.gstBps ?? 0 },
          term: sale.termId === null ? null : await this.repo.term(sale.termId, tx),
          basis: sale.basis,
          sale,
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
      {
        qty: p.qty,
        unitPricePaise: unit,
        skuGstBps: gstBpsOf(snap.facts.gstRate),
        vendorDiscountPaise: big(snap.facts.vendorDiscountPaise) ?? 0n,
        farmxDiscountPaise: big(snap.facts.farmxDiscountPaise) ?? 0n,
      },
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
    return {
      kind: kept ? 'CLOSED' : 'ACCRUED',
      amounts: kept ? { ...amounts, amountPaise: 0n } : amounts,
      term,
      basis: term?.basis ?? null,
    };
  }

  /**
   * D-84: priced units go on the vendor's bill of the day. The GST of a sale waits for the vendor's
   * invoice; the GST of a return is taken back as soon as that of its sale may be paid. TDS is set
   * here only when the CA's rule takes it as the goods leave.
   */
  private async book(
    tx: Tx,
    p: PayableRow,
    o: Outcome,
    snap: Snapshot,
    rule: TdsRule | null,
  ): Promise<PayableUpdate> {
    if (o.kind === 'WAIT' || o.kind === 'HOLD' || p.kind === 'KEPT') return {};
    const isReturn = p.kind === 'REVERSAL';
    const value = o.amounts.grossPaise - o.amounts.commissionPaise;
    const billId = await this.deps.settlementBills.put(tx, {
      vendorId: p.vendorId,
      buyerGstin: snap.facts.warehouseGstin ?? null,
      isReturn,
      saleBillId: o.sale?.billId ?? null,
      units: isReturn ? -p.qty : p.qty,
      valuePaise: value,
      gstPaise: o.amounts.gstPaise,
    });
    const paidWithSale =
      isReturn && (o.sale === undefined || o.sale.billId === null || o.sale.gstReleasedAt !== null);
    let tdsPaise: bigint | null = null;
    if (isReturn) {
      if (o.sale !== undefined && o.sale.tdsPaise !== null)
        tdsPaise = -divRound(o.sale.tdsPaise * BigInt(p.qty), BigInt(Math.max(o.sale.qty, 1)));
    } else if (rule?.atDispatch === true) {
      const from = istAt(fyStart(istDay()), '00:00');
      tdsPaise = tdsOn(await this.repo.accruedValue(tx, p.vendorId, from), value, rule);
    }
    return {
      billId,
      tdsPaise,
      gstReleasedAt: paidWithSale && o.kind === 'ACCRUED' ? new Date() : null,
    };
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
