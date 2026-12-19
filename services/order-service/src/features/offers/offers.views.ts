import { toGstStateCode } from '@farmx/common/gst';

import {
  type CouponStatus,
  type DeliveryFee,
  type OffersResult,
  type WaterfallResult,
  fromBasisPoints,
  fromPaise,
} from '../pricing/index.js';
import type { FarmFacts } from '../projections/index.js';
import type { OfferCardView } from './offers.types.js';

/** Engine results (paise / bp) → API views (decimal strings). */

type Card = NonNullable<OffersResult['applied']>;

const cardView = (c: Omit<Card, 'message'>): OfferCardView => ({
  promotionId: c.promotionId,
  code: c.code,
  title: c.title,
  subtitle: c.subtitle,
  badgeText: c.badgeText,
  validUntil: c.endAt.toISOString(),
  conditions: c.conditions,
  freeShipping: c.freeShipping,
  saving: fromPaise(c.saving),
});

const couponView = (s: CouponStatus | null) => s;

export function offersView(r: OffersResult) {
  const inv = r.pricing.invoice;
  return {
    applied: r.applied === null ? null : { ...cardView(r.applied), message: r.applied.message },
    requested: couponView(r.requested),
    autoBonus: r.autoBonus === null ? null : cardView(r.autoBonus),
    alsoEligible: r.alsoEligible.map((c) => ({ ...cardView(c), message: c.message })),
    bundles: r.bundles.map((b) => ({
      promotionId: b.promotionId,
      title: b.title,
      subtitle: b.subtitle,
      bundlePrice: fromPaise(b.bundlePrice),
      savingPerSet: fromPaise(b.savingPerSet),
      sets: b.sets,
      applied: b.applied,
    })),
    nudges: r.nudges.map((n) => ({
      promotionId: n.promotionId,
      code: n.code,
      title: n.title,
      amountToUnlock: fromPaise(n.amountToUnlock),
      progressPct: n.progressPct,
      potentialSaving: fromPaise(n.potentialSaving),
      message: n.message,
    })),
    ineligible: r.ineligible,
    summary: {
      itemSubtotal: fromPaise(inv.itemSubtotal),
      totalSavings: fromPaise(inv.totalSavings),
      finalPayable: fromPaise(inv.finalPayable),
    },
  };
}

export function previewView(
  r: WaterfallResult,
  farm: FarmFacts,
  billToGst: boolean,
  sellerStateCode: string,
  member?: { status: 'ACTIVE' | 'NONE' | 'UNAVAILABLE'; tierCode: string | null },
  /** D-80: delivery address state (any spelling); null / omitted → the farm state. */
  deliveryStateCode?: string | null,
) {
  const inv = r.invoice;
  const gstBilled = billToGst && farm.gstin !== null;
  return {
    /** D-72: UNAVAILABLE = membership could not be checked; prices are list prices. */
    membership: {
      status: member?.status ?? 'NONE',
      tierCode: member?.tierCode ?? null,
      priceDiscount: fromPaise(inv.membership?.priceDiscount ?? 0),
      freightDiscount: fromPaise(inv.membership?.freightDiscount ?? 0),
      /** D-80: this order uses a counted member delivery; how many stay after it. */
      deliveriesLeft: inv.membership?.deliveriesLeft ?? null,
    },
    billing: {
      farmId: farm.farmId,
      farmCode: farm.farmCode,
      name: farm.name,
      gstin: gstBilled ? farm.gstin : null,
      itcEligible: gstBilled,
      placeOfSupply: toGstStateCode(deliveryStateCode ?? farm.stateCode) ?? farm.stateCode,
      sellerStateCode,
    },
    lines: r.lines.map((l) => ({
      variantId: l.variantId,
      sku: l.sku,
      name: l.name,
      qty: l.qty,
      unitPrice: fromPaise(l.unitPrice),
      priceSource: l.priceSource,
      listUnitPrice: fromPaise(l.listUnitPrice),
      memberDiscount: fromPaise(l.memberDiscount),
      lineGross: fromPaise(l.lineGross),
      lineOfferDiscount: fromPaise(l.lineOfferDiscount),
      lineOfferPromotionIds: l.lineOfferPromotionIds,
      pairedQty: l.pairedQty,
      couponDiscount: fromPaise(l.couponDiscount),
      autoBonusDiscount: fromPaise(l.autoBonusDiscount),
      taxableValue: fromPaise(l.taxableValue),
      hsnCode: l.hsnCode,
      gstRate: fromBasisPoints(l.gstRate),
      cgst: fromPaise(l.cgst),
      sgst: fromPaise(l.sgst),
      igst: fromPaise(l.igst),
      lineTotal: fromPaise(l.lineTotal),
    })),
    invoice: {
      itemSubtotal: fromPaise(inv.itemSubtotal),
      lineOfferDiscount: fromPaise(inv.lineOfferDiscount),
      couponDiscount: fromPaise(inv.couponDiscount),
      autoBonusDiscount: fromPaise(inv.autoBonusDiscount),
      taxableAmount: fromPaise(inv.taxableAmount),
      freight: fromPaise(inv.freight),
      freightDiscount: fromPaise(inv.freightDiscount),
      freightGst: fromPaise(inv.freightGst),
      gstByHsn: inv.gstByHsn.map((g) => ({
        hsnCode: g.hsnCode,
        rate: fromBasisPoints(g.rate),
        taxable: fromPaise(g.taxable),
        cgst: fromPaise(g.cgst),
        sgst: fromPaise(g.sgst),
        igst: fromPaise(g.igst),
      })),
      cgst: fromPaise(inv.cgst),
      sgst: fromPaise(inv.sgst),
      igst: fromPaise(inv.igst),
      gstTotal: fromPaise(inv.gstTotal),
      interState: inv.interState,
      totalSavings: fromPaise(inv.totalSavings),
      finalPayable: fromPaise(inv.finalPayable),
      saved: fromPaise(inv.totalSavings),
    },
    deliveryFee: deliveryFeeView(inv.delivery, r.freeDeliveryGap),
    appliedPromotions: r.applied.map((a) => ({ ...a, discount: fromPaise(a.discount) })),
    couponStatus: r.couponStatus,
    bundles: r.bundles.map((b) => ({
      promotionId: b.promotionId,
      title: b.title,
      bundlePrice: fromPaise(b.bundlePrice),
      savingPerSet: fromPaise(b.savingPerSet),
      sets: b.sets,
      applied: b.applied,
    })),
  };
}

/**
 * D-80 buyer view of the delivery fee (PDF p.17): the parts, minimum, benefit and what is payable
 * (₹, before GST). null = priced by the flat rule (engine off / nothing published / no lane).
 * Never carries FarmX's shipment cost.
 */
export function deliveryFeeView(d: DeliveryFee | undefined, freeDeliveryGap: number | null = null) {
  if (d === undefined) return null;
  const kg = (g: number) => (g / 1000).toFixed(3);
  return {
    status: d.status,
    message: d.status === 'QUOTE_REQUIRED' ? 'Contact us for a quote for this order.' : null,
    rateVersion: d.rateVersion,
    vehicle: d.vehicleCode,
    coldVehicle: d.coldVehicleCode,
    distanceKm: d.km,
    distanceEstimated: d.estimated,
    deliveryDays: d.deliveryDays,
    billableKg: { normal: kg(d.billableGrams.normal), cold: kg(d.billableGrams.cold) },
    weightEstimated: d.billableGrams.estimated,
    parts: {
      baseDrop: fromPaise(d.parts.baseDrop),
      distance: fromPaise(d.parts.distance),
      extraWeight: fromPaise(d.parts.extraWeight),
      fuelAdjustment: fromPaise(d.parts.fuelAdjustment),
      courier: fromPaise(d.parts.courier),
      bulk: fromPaise(d.parts.bulk),
      cold: fromPaise(d.parts.cold),
      outOfRoute: fromPaise(d.parts.outOfRoute),
    },
    calculated: fromPaise(d.calculatedPaise),
    minimum: fromPaise(d.minimumPaise),
    minimumApplied: d.minimumApplied,
    fullFee: fromPaise(d.fullFeePaise),
    benefit:
      d.benefit === null
        ? null
        : {
            source: d.benefit.source,
            ref: d.benefit.ref,
            saving: fromPaise(d.benefit.savingPaise),
          },
    payable: fromPaise(d.payablePaise),
    /** Shown before payment: what a delivery that fails because of the buyer costs (+ GST). */
    failedDelivery: {
      percent: (d.failedDeliveryBp ?? 0) / 100,
      charge: fromPaise(Math.round((d.fullFeePaise * (d.failedDeliveryBp ?? 0)) / 10_000)),
    },
    /** "Add ₹799 more for free delivery" (cart / preview only). */
    freeDeliveryGap: freeDeliveryGap === null ? null : fromPaise(freeDeliveryGap),
  };
}
