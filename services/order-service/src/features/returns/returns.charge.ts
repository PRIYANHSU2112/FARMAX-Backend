import type { FreightBreakdown } from '../orders/index.js';
import { gstFor, toPaise } from '../pricing/index.js';

export interface FailedDeliveryCharge {
  taxablePaise: number;
  /** Including GST; the same for CGST + SGST and IGST. */
  totalPaise: number;
  sac: string;
  gstRateBp: number;
}

/**
 * D-80 P8: the buyer caused a failed delivery → a share of the fee before discounts (frozen on the
 * order at checkout) + GST, never more than `capPaise` (the refund it is taken from). null =
 * nothing to charge (flat-rule order, share 0 %, nothing to refund).
 */
export const failedDeliveryCharge = (
  order: { freight: { toFixed(digits: number): string }; freightBreakdown: unknown },
  capPaise: number,
): FailedDeliveryCharge | null => {
  const b = order.freightBreakdown as FreightBreakdown | null;
  if (b === null) return null;
  const total = (taxable: number) => {
    const t = gstFor(taxable, b.gstRateBp, b.interState);
    return taxable + t.cgst + t.sgst + t.igst;
  };
  let taxablePaise = Math.min(
    Math.round((toPaise(order.freight.toFixed(2)) * (b.failedDeliveryBp ?? 0)) / 10_000),
    Math.floor((Math.max(0, capPaise) * 10_000) / (10_000 + b.gstRateBp)),
  );
  // The GST halves round up: at most a paisa or two over the cap.
  while (taxablePaise > 0 && total(taxablePaise) > capPaise) taxablePaise -= 1;
  return taxablePaise <= 0
    ? null
    : { taxablePaise, totalPaise: total(taxablePaise), sac: b.sac, gstRateBp: b.gstRateBp };
};
