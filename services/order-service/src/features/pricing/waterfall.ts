import { toGstStateCode } from '@farmx/common/gst';
import {
  type DeliveryQuote,
  applyDeliveryBenefit,
  billableGrams,
  quoteDelivery,
} from '@farmx/infra/delivery';

import { baseWeights, priceOrderPromo } from './coupon.js';
import { checkMinOrder, checkStatic, formatRupees } from './eligibility.js';
import { gstFor, groupByHsn } from './gst.js';
import { type BundleInfo, applyLineOffers } from './line-offers.js';
import { type Paise, percentOf, sum } from './money.js';
import type {
  AppliedPromotion,
  BuyerContext,
  DeliveryContext,
  Invoice,
  MembershipPricing,
  PricedLine,
  PricingConfig,
  PricingLine,
  PromoDef,
  ReasonCode,
} from './pricing.types.js';
import {
  type DeliveryFacts,
  type FeeParts,
  bestFreightBenefit,
  freeDeliveryGap,
  freightFor,
  isColdChain,
  memberDeliverySaving,
  outsideDeliveryLimits,
  waivedBy,
} from './shipping.js';
import { type Priced, bestBonus, resolveStack } from './stacking.js';

/**
 * The price waterfall, strict order (BL-02):
 *   0 base price → 0b member price → A line offers → B one manual coupon → B2 one auto bonus →
 *   C freight (member waiver first) → D GST.
 * Pure: same input, same output; every amount is integer paise.
 */
export interface WaterfallInput {
  lines: readonly PricingLine[];
  /** D-72: null = no membership pricing (not a member, programme off, wallet-service down). */
  membership?: MembershipPricing | null;
  /** Live promotions (any kind); eligibility is checked here. */
  promotions: readonly PromoDef[];
  buyer: BuyerContext;
  config: PricingConfig;
  /** Normalised (trim + UPPERCASE) or null. */
  couponCode: string | null;
  applyBundleIds: readonly string[];
  /** D-80 fee engine input; absent / null = the FREIGHT_* env rule. */
  delivery?: DeliveryContext | null;
}

export interface CouponStatus {
  code: string;
  applied: boolean;
  promotionId: string | null;
  reasonCode: ReasonCode | 'NOT_FOUND' | 'NOT_APPLICABLE' | 'DISPLACED' | null;
  message: string | null;
}

export interface WaterfallResult {
  lines: PricedLine[];
  invoice: Invoice;
  applied: AppliedPromotion[];
  bundles: BundleInfo[];
  couponStatus: CouponStatus | null;
  /** D-80: items to add for free delivery; null = already free, or no offer can be reached. */
  freeDeliveryGap: Paise | null;
}

/** Member unit price: list − round-half-up(list × bp / 10 000), per unit (lineGross = unit × qty). */
export const memberUnitPrice = (list: Paise, bp: number): Paise => list - percentOf(list, bp);

export function priceCart(input: WaterfallInput): WaterfallResult {
  const { buyer, config } = input;
  const membership = input.membership ?? null;
  const live = input.promotions.filter((p) => checkStatic(p, buyer).ok);
  const ofKind = (kind: PromoDef['kind']) => live.filter((p) => p.kind === kind);

  // ── 0b: member price (before every offer, so offers and minimums see it) ──
  const bp = membership?.discountBp ?? 0;
  const baseLines: PricingLine[] = input.lines.map((l) => {
    const unit = bp > 0 ? memberUnitPrice(l.unitPrice, bp) : l.unitPrice;
    return unit < l.unitPrice
      ? { ...l, unitPrice: unit, priceSource: 'MEMBER', listUnitPrice: l.unitPrice }
      : l;
  });

  // ── A ──
  const phaseA = applyLineOffers(baseLines, ofKind('LINE_OFFER'), input.applyBundleIds);
  const linesA = phaseA.lines;
  const delivery = input.delivery ?? null;
  const quote = delivery === null ? null : quoteFor(linesA, delivery);
  const freight = quote === null ? freightFor(linesA, config) : quote.fullFeePaise;

  const facts: DeliveryFacts = {
    cold: linesA.some((l) => isColdChain(l.line.temperatureClass)),
    grams: quote === null ? null : quote.billable.normal.grams + quote.billable.cold.grams,
    km: delivery?.km ?? null,
  };
  const waived = (p: PromoDef) => waivedBy(p, freight, facts);

  // ── B: the manual coupon ──
  let couponStatus: CouponStatus | null = null;
  let coupon: Priced | null = null;
  if (input.couponCode !== null) {
    const result = resolveCoupon(input.couponCode, input.promotions, buyer, linesA, facts);
    couponStatus = result.status;
    coupon = result.priced;
  }

  // ── B2: one auto bonus, stacked or competing [R2] ──
  const bonus = bestBonus(
    ofKind('AUTO_BONUS').filter((p) => p.isAutoApply),
    linesA,
    waived,
  );
  const stack = resolveStack(coupon, bonus, linesA, waived);
  if (stack.displaced !== null && couponStatus !== null && stack.coupon === null) {
    couponStatus = {
      ...couponStatus,
      applied: false,
      reasonCode: 'DISPLACED',
      message: `${stack.displaced.winner.title} saves more and cannot be combined; only one applies.`,
    };
  }
  const couponShares = stack.coupon?.shares ?? linesA.map(() => 0);
  const bonusShares = stack.bonus?.shares ?? linesA.map(() => 0);

  // ── C: freight ──
  const carriers = [stack.coupon?.promo, stack.bonus?.promo].filter(
    (p): p is PromoDef => p !== undefined,
  );
  let freightBenefit = bestFreightBenefit(freight, linesA, ofKind('SHIPPING'), carriers, facts);

  // ── D: GST ──
  // D-80: place of supply = delivery address state (the farm state when unknown), GST-coded.
  const supply = toGstStateCode(buyer.deliveryStateCode ?? buyer.stateCode);
  const interState = supply !== null && supply !== (delivery?.stateCode ?? config.sellerStateCode);
  const payer = new Map(input.promotions.map((p) => [p.id, p.fundedByVendorId]));
  const lines: PricedLine[] = linesA.map((l, i) => {
    const lineOfferDiscount = l.bundleDiscount + l.offerDiscount;
    const couponDiscount = couponShares[i] ?? 0;
    const autoBonusDiscount = bonusShares[i] ?? 0;
    const taxableValue = Math.max(
      0,
      l.lineGross - lineOfferDiscount - couponDiscount - autoBonusDiscount,
    );
    const tax = gstFor(taxableValue, l.line.gstRate, interState);
    const allocations = [
      ...l.perPromo,
      ...(stack.coupon !== null && couponDiscount > 0
        ? [{ promotionId: stack.coupon.promo.id, amount: couponDiscount }]
        : []),
      ...(stack.bonus !== null && autoBonusDiscount > 0
        ? [{ promotionId: stack.bonus.promo.id, amount: autoBonusDiscount }]
        : []),
    ].map((a) => ({ ...a, vendorId: payer.get(a.promotionId) ?? null }));
    return {
      variantId: l.line.variantId,
      sku: l.line.sku,
      name: l.line.name,
      qty: l.line.qty,
      unitPrice: l.line.unitPrice,
      priceSource: l.line.priceSource,
      listUnitPrice: l.line.listUnitPrice ?? l.line.unitPrice,
      memberDiscount: ((l.line.listUnitPrice ?? l.line.unitPrice) - l.line.unitPrice) * l.line.qty,
      lineGross: l.lineGross,
      lineOfferDiscount,
      lineOfferPromotionIds: l.promotionIds,
      pairedQty: l.pairedQty,
      couponDiscount,
      autoBonusDiscount,
      taxableValue,
      hsnCode: l.line.hsnCode,
      gstRate: l.line.gstRate,
      ...tax,
      lineTotal: taxableValue + tax.cgst + tax.sgst + tax.igst,
      allocations,
    };
  });
  // C: the promotion's or the member's delivery benefit, whichever saves more (D-80: a tie goes to
  // the admin promotion, so no member delivery is used up). A fee left between ₹0 and the minimum
  // is raised to the minimum.
  const items = sum(lines.map((l) => l.taxableValue));
  const memberBenefit = membership?.freeFreight ?? null;
  const memberSaving =
    memberBenefit === null
      ? { saving: 0, counted: false }
      : memberDeliverySaving(memberBenefit, feeParts(freight, quote, facts), items, facts);
  const feeBenefit = applyDeliveryBenefit(
    freight,
    [
      ...(freightBenefit.promotionId === null
        ? []
        : [
            {
              source: 'PROMOTION' as const,
              ref: freightBenefit.promotionId,
              savingPaise: freightBenefit.discount,
            },
          ]),
      ...(membership != null && memberSaving.saving > 0
        ? [
            {
              source: 'MEMBERSHIP' as const,
              ref: membership.tierCode,
              savingPaise: memberSaving.saving,
            },
          ]
        : []),
    ],
    quote?.minimumPaise ?? 0,
  );
  const won = feeBenefit.benefit;
  const memberFreight = won?.source === 'MEMBERSHIP' ? won.savingPaise : 0;
  const deliveriesLeft =
    memberFreight > 0 && memberSaving.counted ? (memberBenefit?.left ?? 1) - 1 : null;
  freightBenefit =
    won?.source === 'PROMOTION'
      ? { discount: won.savingPaise, promotionId: won.ref }
      : { discount: 0, promotionId: null };
  const freightDiscount = freightBenefit.discount + memberFreight;
  const freightTaxable = freight - freightDiscount;
  const freightTax = gstFor(freightTaxable, config.freightGstRate, interState);
  const gstRows = [
    ...lines.map((l) => ({
      hsnCode: l.hsnCode,
      rate: l.gstRate,
      taxable: l.taxableValue,
      cgst: l.cgst,
      sgst: l.sgst,
      igst: l.igst,
    })),
    ...(freight > 0
      ? [
          {
            hsnCode: config.freightSacCode,
            rate: config.freightGstRate,
            taxable: freightTaxable,
            ...freightTax,
          },
        ]
      : []),
  ];
  const gstByHsn = groupByHsn(gstRows);
  const cgst = sum(gstByHsn.map((g) => g.cgst));
  const sgst = sum(gstByHsn.map((g) => g.sgst));
  const igst = sum(gstByHsn.map((g) => g.igst));
  const freightGst = freightTax.cgst + freightTax.sgst + freightTax.igst;
  const lineOfferDiscount = sum(lines.map((l) => l.lineOfferDiscount));
  const couponDiscount = sum(lines.map((l) => l.couponDiscount));
  const autoBonusDiscount = sum(lines.map((l) => l.autoBonusDiscount));
  const taxableAmount = sum(lines.map((l) => l.taxableValue));
  const memberPrice = sum(lines.map((l) => l.memberDiscount));
  const invoice: Invoice = {
    itemSubtotal: sum(lines.map((l) => l.lineGross)),
    lineOfferDiscount,
    couponDiscount,
    autoBonusDiscount,
    taxableAmount,
    freight,
    freightDiscount,
    freightTaxable,
    freightGst,
    gstByHsn,
    cgst,
    sgst,
    igst,
    gstTotal: cgst + sgst + igst,
    interState,
    totalSavings:
      memberPrice + lineOfferDiscount + couponDiscount + autoBonusDiscount + freightDiscount,
    finalPayable: taxableAmount + freightTaxable + cgst + sgst + igst,
    membership:
      membership === null || memberPrice + memberFreight === 0
        ? null
        : {
            tierCode: membership.tierCode,
            programVersion: membership.programVersion,
            priceDiscount: memberPrice,
            freightDiscount: memberFreight,
            deliveriesLeft,
          },
    ...(quote === null || delivery === null
      ? {}
      : {
          delivery: {
            rateVersion: delivery.rates.version,
            status: quote.status,
            warehouseId: delivery.warehouseId,
            km: delivery.km,
            estimated: delivery.estimated,
            deliveryDays: delivery.deliveryDays,
            billableGrams: {
              normal: quote.billable.normal.grams,
              cold: quote.billable.cold.grams,
              estimated: quote.billable.normal.estimated || quote.billable.cold.estimated,
            },
            vehicleCode: quote.vehicleCode,
            coldVehicleCode: quote.coldVehicleCode,
            parts: quote.parts,
            calculatedPaise: quote.calculatedPaise,
            minimumPaise: quote.minimumPaise,
            minimumApplied: quote.minimumApplied,
            fullFeePaise: quote.fullFeePaise,
            benefit: feeBenefit.benefit,
            payablePaise: feeBenefit.payablePaise,
            failedDeliveryBp: delivery.rates.settings.failedDeliveryBp,
          },
        }),
  };

  const applied: AppliedPromotion[] = [
    ...phaseA.applied.map(({ promo, discount }) => toApplied(promo, discount)),
    ...(stack.coupon === null ? [] : [toApplied(stack.coupon.promo, stack.coupon.discount)]),
    ...(stack.bonus === null ? [] : [toApplied(stack.bonus.promo, stack.bonus.discount)]),
  ];
  if (freightBenefit.promotionId !== null) {
    const owner = applied.find((a) => a.promotionId === freightBenefit.promotionId);
    const promo = input.promotions.find((p) => p.id === freightBenefit.promotionId);
    if (owner !== undefined) owner.discount += freightBenefit.discount;
    else if (promo !== undefined) applied.push(toApplied(promo, freightBenefit.discount));
  }
  return {
    lines,
    invoice,
    applied,
    bundles: phaseA.bundles,
    couponStatus,
    freeDeliveryGap:
      freightTaxable === 0
        ? null
        : freeDeliveryGap(
            freight,
            linesA,
            ofKind('SHIPPING'),
            facts,
            memberBenefit === null ? null : { benefit: memberBenefit, items },
          ),
  };
}

/** The cold-chain part of the fee (the whole fee when nothing else is in the cart) and the rest. */
function feeParts(freight: Paise, quote: DeliveryQuote | null, facts: DeliveryFacts): FeeParts {
  if (!facts.cold) return { normal: freight, cold: 0 };
  const coldOnly = quote === null || quote.billable.normal.grams === 0;
  const cold = coldOnly ? freight : Math.min(freight, Math.round(quote.parts.cold / 100) * 100);
  return { normal: freight - cold, cold };
}

/** D-80: billable weight per temperature group of the cart → the full fee from the fee warehouse. */
function quoteFor(lines: readonly { line: PricingLine }[], d: DeliveryContext): DeliveryQuote {
  const billable = billableGrams(
    lines.map(({ line }) => ({
      qty: line.qty,
      grams: line.shipping?.grams ?? null,
      lengthMm: line.shipping?.lengthMm ?? null,
      widthMm: line.shipping?.widthMm ?? null,
      heightMm: line.shipping?.heightMm ?? null,
      cold: isColdChain(line.temperatureClass),
      rootCategoryId: line.categoryPath[0] ?? line.categoryId,
    })),
    d.rates.settings,
  );
  return quoteDelivery(d.rates, {
    warehouseId: d.warehouseId,
    km: d.km,
    normal: billable.normal,
    cold: billable.cold,
    outOfRoutePaise: d.outOfRoutePaise,
    bulkBuyer: d.bulkBuyer,
  });
}

function resolveCoupon(
  code: string,
  promotions: readonly PromoDef[],
  buyer: BuyerContext,
  lines: Parameters<typeof baseWeights>[1],
  facts: DeliveryFacts,
): { status: CouponStatus; priced: Priced | null } {
  const promo = promotions.find((p) => p.kind === 'ORDER_COUPON' && p.code === code);
  const status = (s: Partial<CouponStatus>): CouponStatus => ({
    code,
    applied: false,
    promotionId: promo?.id ?? null,
    reasonCode: null,
    message: null,
    ...s,
  });
  if (promo === undefined)
    return {
      status: status({ reasonCode: 'NOT_FOUND', message: 'This code is not valid.' }),
      priced: null,
    };
  const elig = checkStatic(promo, buyer);
  if (!elig.ok)
    return { status: status({ reasonCode: elig.reasonCode, message: elig.message }), priced: null };
  const weights = baseWeights(promo, lines);
  if (sum(weights) === 0)
    return {
      status: status({
        reasonCode: 'NOT_APPLICABLE',
        message: 'No item in your cart is eligible for this code.',
      }),
      priced: null,
    };
  const min = checkMinOrder(promo, sum(weights));
  if (!min.ok)
    return { status: status({ reasonCode: min.reasonCode, message: min.message }), priced: null };
  const priced = { promo, ...priceOrderPromo(promo, weights) };
  const limit = promo.freeShipping ? outsideDeliveryLimits(promo, facts) : null;
  if (priced.discount === 0 && (!promo.freeShipping || limit !== null))
    return {
      status: status({
        reasonCode: 'NOT_APPLICABLE',
        message: limit ?? 'This code gives no saving on this cart.',
      }),
      priced: null,
    };
  return {
    status: status({
      applied: true,
      message:
        priced.discount > 0
          ? `You save ${formatRupees(priced.discount)} with ${code}.`
          : `Free shipping with ${code}.`,
    }),
    priced,
  };
}

const toApplied = (promo: PromoDef, discount: Paise): AppliedPromotion => ({
  promotionId: promo.id,
  code: promo.code,
  title: promo.title,
  kind: promo.kind,
  discount,
});
