import {
  type DeliveryRates,
  applyDeliveryBenefit,
  billableGrams,
  quoteDelivery,
  shipmentCost,
} from '@farmx/infra/delivery';

import { type DeliveryFee, gstFor } from '../pricing/index.js';

/** One order line's pack facts, frozen at checkout (a partial cancel reprices the kept units). */
export interface FrozenFreightLine {
  lineNo: number;
  variantId: string;
  qty: number;
  grams: number | null;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  cold: boolean;
  rootCategoryId: string | null;
}

/**
 * `orders.freightBreakdown` (D-80): the buyer fee as quoted + what a refund needs to reprice it
 * (lines, bulk, GST) + FarmX's internal shipment cost. Buyer views never show `shipments`.
 * `billed` = the freight still to bill after partial cancels (invoices read it instead of the trace).
 */
export interface FreightBreakdown extends DeliveryFee {
  sac: string;
  gstRateBp: number;
  interState: boolean;
  bulkBuyer: boolean;
  lines: FrozenFreightLine[];
  shipments: {
    warehouseId: string;
    kind: 'NORMAL' | 'COLD';
    vehicleCode: string;
    grams: number;
    costPaise: number | null;
  }[];
  billed?: { taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number };
}

/** FarmX's cost of the fee's shipments (normal + cold parts). Internal only. */
export function shipmentsOf(rates: DeliveryRates, d: DeliveryFee): FreightBreakdown['shipments'] {
  const out: FreightBreakdown['shipments'] = [];
  const add = (kind: 'NORMAL' | 'COLD', code: string | null, grams: number) => {
    if (code === null || grams <= 0) return;
    out.push({
      warehouseId: d.warehouseId,
      kind,
      vehicleCode: code,
      grams,
      costPaise: shipmentCost(rates, d.warehouseId, code, d.km, grams, kind),
    });
  };
  add('NORMAL', d.vehicleCode, d.billableGrams.normal);
  add('COLD', d.coldVehicleCode, d.billableGrams.cold);
  return out;
}

const taxTotal = (t: { cgst: number; sgst: number; igst: number }) => t.cgst + t.sgst + t.igst;

/**
 * D-80 partial cancel: the fee on the units kept, with the order's OWN rate version, km and frozen
 * pack facts; the benefit the order had still applies (free stays free; a fixed saving is capped
 * at the new fee; the minimum rule holds). Refund = what was billed − the new fee, with its GST;
 * never negative. null = nothing to reprice (flat-rule order, or the kept units need a quote).
 */
export function freightAfterCancel(
  rates: DeliveryRates,
  b: FreightBreakdown,
  keptQty: ReadonlyMap<number, number>,
): {
  fullFeePaise: number;
  billed: NonNullable<FreightBreakdown['billed']>;
  refundPaise: number;
} | null {
  const items = b.lines
    .map((l) => ({ ...l, qty: keptQty.get(l.lineNo) ?? 0 }))
    .filter((l) => l.qty > 0);
  if (items.length === 0) return null;
  const billable = billableGrams(items, rates.settings);
  const quote = quoteDelivery(rates, {
    warehouseId: b.warehouseId,
    km: b.km,
    normal: billable.normal,
    cold: billable.cold,
    outOfRoutePaise: b.parts.outOfRoute,
    bulkBuyer: b.bulkBuyer,
  });
  if (quote.status === 'QUOTE_REQUIRED') return null;
  const free = b.benefit !== null && b.payablePaise === 0;
  const payable = free
    ? 0
    : b.benefit === null
      ? quote.fullFeePaise
      : applyDeliveryBenefit(quote.fullFeePaise, [b.benefit], quote.minimumPaise).payablePaise;
  const oldTaxable = b.billed?.taxablePaise ?? b.payablePaise;
  const oldTax = b.billed
    ? b.billed.cgstPaise + b.billed.sgstPaise + b.billed.igstPaise
    : taxTotal(gstFor(oldTaxable, b.gstRateBp, b.interState));
  const taxable = Math.min(payable, oldTaxable);
  const tax = gstFor(taxable, b.gstRateBp, b.interState);
  return {
    fullFeePaise: quote.fullFeePaise,
    billed: {
      taxablePaise: taxable,
      cgstPaise: tax.cgst,
      sgstPaise: tax.sgst,
      igstPaise: tax.igst,
    },
    refundPaise: Math.max(0, oldTaxable + oldTax - (taxable + taxTotal(tax))),
  };
}
