import { ConflictError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { DraftLot } from '../../adapters/accounting-client.js';
import { emitWarehouseEvent } from '../../adapters/events.js';
import { uuidv7 } from '../../adapters/uuid.js';
import { isVendorOwned } from '../stock/index.js';
import type { TitleAllocation, TitleInsert } from './consignment.repository.js';

/** Shipment status at which each title trigger fires (W19.02 rule; BL-10 default FULFILMENT). */
export const TRIGGER_STATUS = {
  RESERVATION: 'ALLOCATED',
  DISPATCH: 'DISPATCHED',
  DELIVERY: 'DELIVERED',
  FULFILMENT: 'FULFILLED',
} as const;
export type TitleTrigger = keyof typeof TRIGGER_STATUS;
const FIRES = new Set<string>(Object.values(TRIGGER_STATUS));
/** Every move from allocation on: the trigger of a lot is fixed at its first one (D-84). */
const FREEZES = new Set([
  ...FIRES,
  'ASSIGNED',
  'PICKING',
  'PACKING',
  'QC',
  'READY_TO_DISPATCH',
  'OUT_FOR_DELIVERY',
]);
/** Title that passes at one of these covers goods still on the road. */
const BEFORE_DELIVERY = new Set(['RESERVATION', 'DISPATCH']);

/**
 * D-84: who pays for units of a shipment that did not stay with the buyer. NOBODY = good, back in the
 * vendor's stock; BUYER = the units turned out to be delivered after all.
 */
export type TitleBearer = 'NOBODY' | 'VENDOR' | 'FARMX' | 'LOGISTICS' | 'BUYER';

export interface DecidedUnits {
  /** With the source type: one decision per unit row, ever. */
  sourceId: string;
  eventKey: string;
  allocationId: string;
  qty: number;
  borneBy: TitleBearer;
}

/**
 * Delivered units per allocation. The delivered units of a line are handed to its vendor-owned lots
 * first, in order (which unit reached the buyer is not recorded; the vendor is never left unpaid for
 * a delivered unit).
 */
export const deliveredShares = (
  rows: readonly Pick<TitleAllocation, 'allocationId' | 'lineNo' | 'pickedQty' | 'deliveredQty'>[],
): Map<string, number> => {
  const left = new Map<number, number>();
  return new Map(
    rows.map((a) => {
      const rest = left.get(a.lineNo) ?? a.deliveredQty;
      const qty = Math.min(a.pickedQty, rest);
      left.set(a.lineNo, rest - qty);
      return [a.allocationId, qty];
    }),
  );
};

/** The share of `qty` units in the offers and the membership saving of their order line. */
export const discountShares = (
  a: Pick<TitleAllocation, 'lineQty' | 'vendorDiscountPaise' | 'farmxDiscountPaise'>,
  qty: number,
) => {
  const share = (whole: bigint) =>
    (whole * BigInt(qty) * 2n + BigInt(a.lineQty)) / (2n * BigInt(a.lineQty));
  return {
    vendorDiscountPaise: share(a.vendorDiscountPaise),
    farmxDiscountPaise: share(a.farmxDiscountPaise),
  };
};

export interface LossLine {
  key: string;
  ownerType: string;
  vendorId: string | null;
  variantId: string;
  batchId: string;
  qty: number;
}

/**
 * D-77 W19.03 title events of vendor-owned (SOR / JIT) stock, always in the caller's transaction
 * and insert-once (unique source × key), so retries and replays write nothing twice. Every new
 * row goes out as an id-only event for vendor-service (payable / reversal, P8).
 */
export class TitleEvents {
  constructor(
    private readonly deps: Pick<Cradle, 'consignmentRepository' | 'fulfilmentSettings'>,
  ) {}

  private get repo() {
    return this.deps.consignmentRepository;
  }

  /**
   * ShipmentFlow.move hook: TRANSFER at the rule's trigger status; REVERSAL on cancel. Goods that come
   * back are decided unit by unit (`decideInTx`), because a bad unit may be FarmX's loss.
   */
  async onShipmentMove(
    tx: Tx,
    s: { id: string; orderId: string; shipmentNo: string },
    to: string,
  ): Promise<void> {
    if (to === 'CANCELLED') return this.reverse(tx, s.id, s.shipmentNo);
    if (!FREEZES.has(to)) return;
    const { 'fulfilment.titleCutoverAt': cutover } = await this.deps.fulfilmentSettings.all(
      'GLOBAL',
      tx,
    );
    await this.repo.freezeTriggers(tx, s.id, cutover);
    if (!FIRES.has(to)) return;
    const all = await this.repo.titleAllocations(tx, s.id);
    const rows = all.filter((a) => TRIGGER_STATUS[a.titleTrigger as TitleTrigger] === to);
    if (rows.length === 0) return;
    const delivered = deliveredShares(all);
    const now = new Date();
    const inserts: TitleInsert[] = [];
    for (const a of rows) {
      const qty =
        to === 'ALLOCATED'
          ? a.qty
          : to === 'DISPATCHED'
            ? a.pickedQty
            : (delivered.get(a.allocationId) ?? 0);
      if (qty <= 0) continue;
      inserts.push({
        kind: 'TRANSFER',
        sourceType: 'ALLOCATION',
        sourceId: a.allocationId,
        eventKey: 'TRANSFER',
        vendorId: a.vendorId,
        ownerType: a.ownerType,
        warehouseId: a.warehouseId,
        variantId: a.variantId,
        batchId: a.batchId,
        qty,
        shipmentId: s.id,
        orderId: s.orderId,
        orderLineNo: a.orderLineNo,
        unitPricePaise: a.unitPricePaise,
        ...discountShares(a, qty),
        ruleId: a.ruleId,
        titleTrigger: a.titleTrigger,
        refNo: s.shipmentNo,
        occurredAt: now,
      });
    }
    await this.write(tx, inserts);
  }

  /** D-84 dispatch draft: the vendor-owned lots that leave with a shipment and are not the buyer's yet. */
  async draftLots(shipmentId: string): Promise<DraftLot[]> {
    const rows = await this.repo.titleAllocations(undefined, shipmentId);
    return rows
      .filter((a) => a.pickedQty > 0 && a.titleTrigger !== 'RESERVATION')
      .map((a) => {
        const d = discountShares(a, a.pickedQty);
        return {
          allocationId: a.allocationId,
          vendorId: a.vendorId,
          variantId: a.variantId,
          batchId: a.batchId,
          sku: a.sku,
          qty: a.pickedQty,
          unitPricePaise: Number(a.unitPricePaise),
          vendorDiscountPaise: Number(d.vendorDiscountPaise),
          farmxDiscountPaise: Number(d.farmxDiscountPaise),
          gstRate: a.gstRate,
          atDispatch: a.titleTrigger === 'DISPATCH',
        };
      });
  }

  /**
   * D-84: settles units that came back or got lost. The vendor's sale is taken back when the goods are
   * its stock again or it is at fault (REVERSAL); when FarmX or the carrier is, the vendor keeps the
   * sale (KEPT) or, if title had not passed yet, is paid for its goods (LOSS). FarmX-owned lots skip.
   * `RETURN` = units the buyer had received; `RTO` / `LOSS_CASE` = units that never got there.
   * shortcut: when the papers disagree with what physically came back, only units still open on the
   * lot are settled; the rest stays in the cost of sale.
   */
  async decideInTx(
    tx: Tx,
    d: {
      sourceType: 'RETURN' | 'RTO' | 'LOSS_CASE';
      shipmentId: string;
      refNo: string;
      units: readonly DecidedUnits[];
    },
  ): Promise<void> {
    if (d.units.length === 0) return;
    const lots = new Map(
      (await this.repo.titleAllocations(tx, d.shipmentId, true)).map((a) => [a.allocationId, a]),
    );
    const sales = new Map(
      (await this.repo.openTransfers(tx, d.shipmentId)).map((t) => [t.sourceId, t]),
    );
    const now = new Date();
    const inserts: TitleInsert[] = [];
    for (const u of d.units) {
      const a = lots.get(u.allocationId);
      if (a === undefined || u.qty <= 0) continue;
      const t = sales.get(u.allocationId);
      const delivered = d.sourceType === 'RETURN';
      if (
        delivered &&
        t === undefined &&
        a.titleTrigger === 'FULFILMENT' &&
        a.status === 'DELIVERED'
      )
        throw new ConflictError('Mark the shipment as fulfilled first, then decide the return', {
          details: { reason: 'TITLE_PENDING', shipmentId: d.shipmentId },
        });
      const source = { sourceType: d.sourceType, sourceId: u.sourceId, eventKey: u.eventKey };
      const common = {
        vendorId: a.vendorId,
        ownerType: a.ownerType,
        warehouseId: a.warehouseId,
        variantId: a.variantId,
        batchId: a.batchId,
        shipmentId: d.shipmentId,
        orderId: a.orderId,
        orderLineNo: a.orderLineNo,
        refNo: d.refNo,
        occurredAt: now,
      };
      const vendorSide = u.borneBy === 'NOBODY' || u.borneBy === 'VENDOR';
      const borneBy = u.borneBy === 'NOBODY' ? null : u.borneBy;
      if (t !== undefined && (delivered || BEFORE_DELIVERY.has(t.titleTrigger ?? a.titleTrigger))) {
        const qty = Math.min(u.qty, t.open);
        if (qty <= 0) continue;
        t.open -= qty;
        inserts.push({
          ...common,
          ...source,
          kind: vendorSide ? 'REVERSAL' : 'KEPT',
          qty,
          borneBy,
          unitPricePaise: t.unitPricePaise,
          ruleId: t.ruleId,
          titleTrigger: t.titleTrigger,
          reversesId: t.id,
        });
      } else if (u.borneBy === 'BUYER')
        // Its own source id: the lot's TRANSFER row exists already for the units counted at the door.
        inserts.push({
          ...common,
          ...source,
          sourceId: uuidv7(),
          kind: 'TRANSFER',
          qty: u.qty,
          unitPricePaise: a.unitPricePaise,
          ...discountShares(a, u.qty),
          ruleId: a.ruleId,
          titleTrigger: a.titleTrigger,
        });
      else if (!vendorSide)
        inserts.push({
          ...common,
          ...source,
          kind: 'LOSS',
          qty: u.qty,
          borneBy,
          listPricePaise: (await this.repo.listPrices(tx, [a.variantId])).get(a.variantId) ?? null,
        });
    }
    await this.write(tx, inserts);
  }

  /**
   * LOSS: FarmX-borne write-off / transit loss of SOR / JIT units (Decision 10 / 18). The vendor is
   * still paid: list price (selling price, else MRP) snapshot for vendor-service. FarmX lines skip.
   */
  async lossInTx(
    tx: Tx,
    d: {
      sourceType: 'WRITE_OFF' | 'TRANSFER_CLAIM';
      sourceId: string;
      refNo: string;
      warehouseId: string;
      /** The carrier pays FarmX back for its own damage (transfer claims). */
      borneBy?: 'FARMX' | 'LOGISTICS';
      lines: readonly LossLine[];
    },
  ): Promise<void> {
    const lines = d.lines.filter(
      (l) => isVendorOwned(l.ownerType) && l.vendorId !== null && l.qty > 0,
    );
    if (lines.length === 0) return;
    const prices = await this.repo.listPrices(
      tx,
      lines.map((l) => l.variantId),
    );
    const now = new Date();
    await this.write(
      tx,
      lines.map((l) => ({
        kind: 'LOSS',
        sourceType: d.sourceType,
        sourceId: d.sourceId,
        eventKey: l.key,
        vendorId: l.vendorId ?? '',
        ownerType: l.ownerType as TitleInsert['ownerType'],
        warehouseId: d.warehouseId,
        variantId: l.variantId,
        batchId: l.batchId,
        qty: l.qty,
        borneBy: d.borneBy ?? 'FARMX',
        listPricePaise: prices.get(l.variantId) ?? null,
        refNo: d.refNo,
        occurredAt: now,
      })),
    );
  }

  /** Cancelled shipment: what is still open of its TRANSFER events comes back (one per allocation). */
  private async reverse(tx: Tx, shipmentId: string, refNo: string): Promise<void> {
    const open = (await this.repo.openTransfers(tx, shipmentId)).filter((t) => t.open > 0);
    const now = new Date();
    await this.write(
      tx,
      open.map((t) => ({
        kind: 'REVERSAL',
        sourceType: 'ALLOCATION',
        sourceId: t.sourceId,
        eventKey: 'REVERSAL',
        vendorId: t.vendorId,
        ownerType: t.ownerType,
        warehouseId: t.warehouseId,
        variantId: t.variantId,
        batchId: t.batchId,
        qty: t.open,
        shipmentId,
        orderId: t.orderId,
        orderLineNo: t.orderLineNo,
        unitPricePaise: t.unitPricePaise,
        ruleId: t.ruleId,
        titleTrigger: t.titleTrigger,
        reversesId: t.id,
        refNo,
        occurredAt: now,
      })),
    );
  }

  private async write(tx: Tx, rows: readonly TitleInsert[]): Promise<void> {
    const withIds = rows.map((r) => ({ ...r, id: uuidv7() }));
    const written = new Set(await this.repo.insertTitles(tx, withIds));
    for (const r of withIds)
      if (written.has(r.id))
        await emitWarehouseEvent(
          tx,
          r.kind === 'REVERSAL' ? 'warehouse.title_reversed.v1' : 'warehouse.title_transferred.v1',
          {
            titleEventId: r.id,
            kind: r.kind as 'TRANSFER' | 'REVERSAL' | 'LOSS' | 'KEPT',
            vendorId: r.vendorId,
          },
          r.id,
        );
  }
}
