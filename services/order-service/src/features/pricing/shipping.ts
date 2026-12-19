import { inScope } from './eligibility.js';
import type { LineAfterA } from './line-offers.js';
import { type Paise, percentOf, sum } from './money.js';
import type { MemberDelivery, PricingConfig, PromoDef } from './pricing.types.js';

const COLD_CHAIN = new Set(['CC_REF', 'CC_FRZ']);

/** 2–8 °C or frozen: shipped in a separate cold-chain consignment. */
export const isColdChain = (temperatureClass: string): boolean => COLD_CHAIN.has(temperatureClass);

/** Freight for the cart: cold-chain freight & packaging when any line needs 2–8 °C / frozen. */
export function freightFor(lines: readonly LineAfterA[], config: PricingConfig): Paise {
  if (lines.length === 0) return 0;
  return lines.some((l) => isColdChain(l.line.temperatureClass))
    ? config.coldChainFreight
    : config.standardFreight;
}

export interface FreightBenefit {
  discount: Paise;
  /** The promotion that gave it (SHIPPING promo, or the coupon / bonus with freeShipping). */
  promotionId: string | null;
}

/** What an offer's delivery limits are checked against; null = not known (fee engine off, no lane). */
export interface DeliveryFacts {
  cold: boolean;
  grams: number | null;
  km: number | null;
}

type ShipLimits = Pick<PromoDef, 'shipIncludeCold' | 'shipMaxWeightGrams' | 'shipMaxDistanceKm'>;

/** D-80: why this cart is outside the offer's delivery limits; an unknown value never passes one. */
export function outsideDeliveryLimits(promo: ShipLimits, f: DeliveryFacts): string | null {
  if (f.cold && !promo.shipIncludeCold) return 'Not valid with cold-chain items.';
  if (promo.shipMaxWeightGrams !== null && (f.grams ?? Infinity) > promo.shipMaxWeightGrams)
    return `Valid for orders up to ${kgText(promo.shipMaxWeightGrams)}.`;
  if (promo.shipMaxDistanceKm !== null && (f.km ?? Infinity) > promo.shipMaxDistanceKm)
    return `Valid up to ${String(promo.shipMaxDistanceKm)} km from our warehouse.`;
  return null;
}

export const kgText = (grams: number) => `${String(grams / 1000)} kg`;

/** Freight a coupon / bonus with `freeShipping` waives on this cart. */
export const waivedBy = (promo: PromoDef, freight: Paise, facts: DeliveryFacts): Paise =>
  promo.freeShipping && outsideDeliveryLimits(promo, facts) === null ? freight : 0;

const eligibleBase = (promo: PromoDef, lines: readonly LineAfterA[]): Paise =>
  sum(lines.map((l) => (inScope(promo, l.line) ? l.pairedAfterA + l.restAfterA : 0)));

/** A SHIPPING promo's saving on this freight; 0 outside its limits or this month's budget. */
function shippingSaving(promo: PromoDef, freight: Paise, facts: DeliveryFacts): Paise {
  if (outsideDeliveryLimits(promo, facts) !== null) return 0;
  const saving =
    promo.benefitType === 'FREE_SHIPPING'
      ? freight
      : promo.benefitType === 'FLAT'
        ? Math.min(freight, promo.flatAmount ?? 0)
        : promo.benefitType === 'PERCENTAGE'
          ? Math.min(percentOf(freight, promo.percentage ?? 0), promo.maxDiscountAmount ?? freight)
          : 0;
  return promo.deliveryBudgetLeft !== null && saving > promo.deliveryBudgetLeft ? 0 : saving;
}

/**
 * Phase C — at most ONE freight benefit, the largest: a coupon / bonus carrying `freeShipping`,
 * or an eligible SHIPPING promo (FREE_SHIPPING = whole freight, FLAT = up to the freight,
 * PERCENTAGE up to its cap), each inside its D-80 limits. Never touches item taxable values.
 */
export function bestFreightBenefit(
  freight: Paise,
  lines: readonly LineAfterA[],
  shippingPromos: readonly PromoDef[],
  carriers: readonly PromoDef[],
  facts: DeliveryFacts,
): FreightBenefit {
  let best: FreightBenefit = { discount: 0, promotionId: null };
  if (freight === 0) return best;
  for (const promo of carriers) {
    const discount = waivedBy(promo, freight, facts);
    if (discount > best.discount) best = { discount, promotionId: promo.id };
  }
  for (const promo of shippingPromos) {
    const base = eligibleBase(promo, lines);
    if (base === 0 || base < promo.minOrderAmount) continue;
    const discount = shippingSaving(promo, freight, facts);
    if (discount > best.discount) best = { discount, promotionId: promo.id };
  }
  return best;
}

/** The fee split a member benefit works on: cold-chain part and everything else. */
export interface FeeParts {
  normal: Paise;
  cold: Paise;
}

const withinMemberLimits = (b: MemberDelivery, facts: DeliveryFacts): boolean =>
  outsideDeliveryLimits(
    { shipIncludeCold: true, shipMaxWeightGrams: b.maxGrams, shipMaxDistanceKm: b.maxKm },
    facts,
  ) === null;

/**
 * D-80 P6: what the tier's delivery benefit takes off this fee. The mode (or the after-quota %)
 * applies to the normal part, `coldBp` to the cold part. `counted` = a full benefit on the normal
 * part, so the order uses one of the period's deliveries.
 */
export function memberDeliverySaving(
  b: MemberDelivery,
  fee: FeeParts,
  items: Paise,
  facts: DeliveryFacts,
): { saving: Paise; counted: boolean } {
  if (items < b.minOrder || !withinMemberLimits(b, facts)) return { saving: 0, counted: false };
  const usedUp = b.left !== null && b.left <= 0;
  const normal = usedUp
    ? percentOf(fee.normal, b.afterQuotaBp)
    : b.mode === 'FREE'
      ? fee.normal
      : b.mode === 'PERCENT'
        ? percentOf(fee.normal, b.percentBp)
        : Math.max(0, fee.normal - b.feePaise);
  return {
    saving: normal + percentOf(fee.cold, b.coldBp),
    counted: b.left !== null && !usedUp && normal > 0,
  };
}

/**
 * D-80 "Add ₹799 more for free delivery": the smallest amount that unlocks a FREE_SHIPPING offer
 * or the buyer's own free member delivery.
 * Hidden when the extra goods, at this cart's own kg per rupee, would break the offer's weight limit.
 */
export function freeDeliveryGap(
  freight: Paise,
  lines: readonly LineAfterA[],
  shippingPromos: readonly PromoDef[],
  facts: DeliveryFacts,
  member: { benefit: MemberDelivery; items: Paise } | null = null,
): Paise | null {
  if (freight === 0) return null;
  /** Too heavy once the cart grows to `min` at its own kg per rupee? */
  const tooHeavy = (min: Paise, base: Paise, maxGrams: number | null) =>
    maxGrams !== null && ((facts.grams ?? 0) * min) / base > maxGrams;
  const gaps = shippingPromos
    .filter((p) => p.benefitType === 'FREE_SHIPPING' && shippingSaving(p, freight, facts) > 0)
    .flatMap((p) => {
      const base = eligibleBase(p, lines);
      const gap = p.minOrderAmount - base;
      if (base === 0 || gap <= 0) return [];
      return tooHeavy(p.minOrderAmount, base, p.shipMaxWeightGrams) ? [] : [gap];
    });
  if (member !== null) {
    const { benefit: b, items } = member;
    const free = b.mode === 'FREE' && (b.left === null || b.left > 0) && !facts.cold;
    const gap = b.minOrder - items;
    if (free && items > 0 && gap > 0 && withinMemberLimits(b, facts))
      if (!tooHeavy(b.minOrder, items, b.maxGrams)) gaps.push(gap);
  }
  return gaps.length === 0 ? null : Math.min(...gaps);
}
