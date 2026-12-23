import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { DraftLot } from '../../adapters/accounting-client.js';
import { emitWarehouseEvent } from '../../adapters/events.js';
import { uuidv7 } from '../../adapters/uuid.js';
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
/** Title already passed on these comes back (the goods never reached / stayed with the buyer). */
const REVERSES = new Set(['CANCELLED', 'RETURNED_TO_WAREHOUSE']);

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

  /** ShipmentFlow.move hook: TRANSFER at the rule's trigger status; REVERSAL on cancel / RTO. */
  async onShipmentMove(
    tx: Tx,
    s: { id: string; orderId: string; shipmentNo: string },
    to: string,
  ): Promise<void> {
    if (REVERSES.has(to)) return this.reverse(tx, s.id, s.shipmentNo, null, null);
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
        ruleId: a.ruleId,
        titleTrigger: a.titleTrigger,
        refNo: s.shipmentNo,
        occurredAt: now,
      });
    }
    await this.write(tx, inserts, 'warehouse.title_transferred.v1');
  }

  /** D-84 dispatch draft: the vendor-owned lots that leave with a shipment and are not the buyer's yet. */
  async draftLots(shipmentId: string): Promise<DraftLot[]> {
    const rows = await this.repo.titleAllocations(undefined, shipmentId);
    return rows
      .filter((a) => a.pickedQty > 0 && a.titleTrigger !== 'RESERVATION')
      .map((a) => ({
        allocationId: a.allocationId,
        vendorId: a.vendorId,
        variantId: a.variantId,
        batchId: a.batchId,
        sku: a.sku,
        qty: a.pickedQty,
        unitPricePaise: Number(a.unitPricePaise),
        gstRate: a.gstRate,
        atDispatch: a.titleTrigger === 'DISPATCH',
      }));
  }

  /** W17 customer return received: reverse the shipment's title for the units that came back. */
  async onReturnReceived(
    tx: Tx,
    d: {
      receiptId: string;
      shipmentId: string;
      refNo: string;
      lines: readonly { variantId: string; batchId: string; qty: number; ownerType: string }[];
    },
  ): Promise<void> {
    for (const l of d.lines)
      if (l.ownerType !== 'FARMX')
        await this.reverse(
          tx,
          d.shipmentId,
          d.refNo,
          { variantId: l.variantId, batchId: l.batchId, qty: l.qty },
          d.receiptId,
        );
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
      lines: readonly LossLine[];
    },
  ): Promise<void> {
    const lines = d.lines.filter(
      (l) => l.ownerType !== 'FARMX' && l.vendorId !== null && l.qty > 0,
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
        listPricePaise: prices.get(l.variantId) ?? null,
        refNo: d.refNo,
        occurredAt: now,
      })),
      'warehouse.title_transferred.v1',
    );
  }

  /** Reverses the un-reversed part of a shipment's TRANSFER events (all, or `qty` of one SKU × batch). */
  private async reverse(
    tx: Tx,
    shipmentId: string,
    refNo: string,
    only: { variantId: string; batchId: string; qty: number } | null,
    /** Return receipt (one reversal per receipt × TRANSFER); null = cancel / RTO (one per allocation). */
    receiptId: string | null,
  ): Promise<void> {
    const open = (await this.repo.openTransfers(tx, shipmentId, only)).filter((t) => t.open > 0);
    if (open.length === 0) return;
    let left = only?.qty ?? Number.MAX_SAFE_INTEGER;
    const now = new Date();
    const inserts: TitleInsert[] = [];
    for (const t of open) {
      const qty = Math.min(t.open, left);
      if (qty <= 0) break;
      left -= qty;
      inserts.push({
        kind: 'REVERSAL',
        sourceType: receiptId === null ? 'ALLOCATION' : 'RETURN',
        sourceId: receiptId ?? t.sourceId,
        eventKey: receiptId === null ? 'REVERSAL' : t.id,
        vendorId: t.vendorId,
        ownerType: t.ownerType,
        warehouseId: t.warehouseId,
        variantId: t.variantId,
        batchId: t.batchId,
        qty,
        shipmentId,
        orderId: t.orderId,
        orderLineNo: t.orderLineNo,
        unitPricePaise: t.unitPricePaise,
        ruleId: t.ruleId,
        titleTrigger: t.titleTrigger,
        reversesId: t.id,
        refNo,
        occurredAt: now,
      });
    }
    await this.write(tx, inserts, 'warehouse.title_reversed.v1');
  }

  private async write(
    tx: Tx,
    rows: readonly TitleInsert[],
    type: 'warehouse.title_transferred.v1' | 'warehouse.title_reversed.v1',
  ): Promise<void> {
    const withIds = rows.map((r) => ({ ...r, id: uuidv7() }));
    const written = new Set(await this.repo.insertTitles(tx, withIds));
    for (const r of withIds)
      if (written.has(r.id))
        await emitWarehouseEvent(
          tx,
          type,
          {
            titleEventId: r.id,
            kind: r.kind as 'TRANSFER' | 'REVERSAL' | 'LOSS',
            vendorId: r.vendorId,
          },
          r.id,
        );
  }
}
