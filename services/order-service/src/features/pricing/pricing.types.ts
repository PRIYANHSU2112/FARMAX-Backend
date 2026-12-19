import type {
  BenefitCandidate,
  DeliveryParts,
  DeliveryRates,
  DeliveryStatus,
} from '@farmx/infra/delivery';

import type { BasisPoints, Paise } from './money.js';

/** Pure engine types: plain data in, plain data out (no Prisma, no Decimal, no I/O). */

export type PromoKind = 'LINE_OFFER' | 'ORDER_COUPON' | 'AUTO_BONUS' | 'SHIPPING';
export type BenefitType = 'FLAT' | 'PERCENTAGE' | 'COMBO' | 'BUNDLE_PAIR' | 'FREE_SHIPPING';
export type PromoScope = 'PLATFORM_WIDE' | 'CATEGORY' | 'PRODUCT' | 'VARIANT' | 'BRAND';
export type PromoTargetType = 'CATEGORY' | 'PRODUCT' | 'VARIANT' | 'BRAND';
export type PromoRuleType =
  'PRODUCTION_TYPE' | 'FARM_CATEGORY' | 'STATE' | 'TERRITORY' | 'PINCODE' | 'BANK' | 'CARD_BIN';
export type PromoAccountType = 'ALL' | 'B2B_GST' | 'RETAIL';
export type PromoFarmHistory = 'ALL' | 'NEW_FARM' | 'EXISTING_FARM';
export type PaymentMethod = 'UPI' | 'CARD' | 'NETBANKING';
export type PromoPaymentMethod = 'ANY' | PaymentMethod;
export type PriceSource = 'LIST' | 'TIER' | 'MEMBER';

/** One cart line, already enriched from the variant projection. */
export interface PricingLine {
  variantId: string;
  productId: string;
  sku: string;
  name: string;
  categoryId: string | null;
  /** Root → self; empty = exact categoryId only. */
  categoryPath: readonly string[];
  brandId: string | null;
  qty: number;
  /** Base price (sellingPrice); the engine lowers it to the member price (D-72) before offers. */
  unitPrice: Paise;
  priceSource: PriceSource;
  /** Set by the engine when a member price replaced `unitPrice` (the list price before it). */
  listUnitPrice?: Paise;
  hsnCode: string;
  gstRate: BasisPoints;
  temperatureClass: string;
  /** D-80 pack size (billable weight); missing = category / general default weight. */
  shipping?: {
    grams: number | null;
    lengthMm: number | null;
    widthMm: number | null;
    heightMm: number | null;
  };
}

/**
 * D-80: the fee warehouse's lane to the delivery PIN and the published rates (order-service read
 * models). Absent = the FREIGHT_* env rule.
 */
export interface DeliveryContext {
  rates: DeliveryRates;
  warehouseId: string;
  km: number;
  outOfRoutePaise: number;
  deliveryDays: number;
  /** km is a district average (the PIN has no centroid). */
  estimated: boolean;
  /** Feed mill: the per-tonne bulk card. */
  bulkBuyer: boolean;
}

/** D-80 buyer view of the delivery fee (never FarmX's cost). */
export interface DeliveryFee {
  rateVersion: number;
  /** QUOTE_REQUIRED = "Contact us for a quote" (checkout refuses it). */
  status: DeliveryStatus;
  warehouseId: string;
  km: number;
  estimated: boolean;
  deliveryDays: number;
  billableGrams: { normal: number; cold: number; estimated: boolean };
  vehicleCode: string | null;
  coldVehicleCode: string | null;
  parts: DeliveryParts;
  calculatedPaise: Paise;
  minimumPaise: Paise;
  minimumApplied: boolean;
  fullFeePaise: Paise;
  benefit: BenefitCandidate | null;
  payablePaise: Paise;
}

export interface PromoTarget {
  targetType: PromoTargetType;
  targetId: string;
  bundleQty: number | null;
}

export interface PromoRule {
  ruleType: PromoRuleType;
  value: string;
}

/** A live promotion as the engine sees it. Amounts in paise, percentages in bp. */
export interface PromoDef {
  id: string;
  code: string | null;
  title: string;
  subtitle: string | null;
  badgeText: string | null;
  kind: PromoKind;
  benefitType: BenefitType;
  flatAmount: Paise | null;
  percentage: BasisPoints | null;
  maxDiscountAmount: Paise | null;
  comboBuyQty: number | null;
  comboGetQty: number | null;
  comboGetPercent: BasisPoints | null;
  bundlePrice: Paise | null;
  freeShipping: boolean;
  /** D-80 free-delivery limits (null = none). */
  shipMaxWeightGrams: number | null;
  shipMaxDistanceKm: number | null;
  shipIncludeCold: boolean;
  /** SHIPPING: what is left of this month's delivery budget; null = no budget. */
  deliveryBudgetLeft: Paise | null;
  scope: PromoScope;
  targets: readonly PromoTarget[];
  rules: readonly PromoRule[];
  minOrderAmount: Paise;
  startAt: Date;
  endAt: Date;
  /** Only ACTIVE promotions reach the engine; kept for the INACTIVE rule. */
  status: 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
  isAutoApply: boolean;
  isStackable: boolean;
  priority: number;
  totalUsageLimit: number | null;
  perFarmLimit: number | null;
  perUserLimit: number | null;
  usedCount: number;
  accountType: PromoAccountType;
  farmHistory: PromoFarmHistory;
  paymentMethod: PromoPaymentMethod;
  isMemberOnly: boolean;
}

/** Who is buying, how they pay and what they have already redeemed. */
export interface BuyerContext {
  farmId: string;
  userId: string;
  gstin: string | null;
  farmCategory: string;
  productionTypes: readonly string[];
  /** Farm state: offer STATE rules only (D-80). */
  stateCode: string | null;
  territoryCode: string | null;
  pinCode: string | null;
  /**
   * D-80: place of supply = the delivery address state (any spelling, "AP" or "37"); null = not
   * known (the farm state is used). Decides CGST + SGST vs IGST.
   */
  deliveryStateCode?: string | null;
  /** Orders already placed by this farm (NEW_FARM / EXISTING_FARM). */
  farmOrderCount: number;
  isMember: boolean;
  paymentMethod: PaymentMethod | null;
  bankCode: string | null;
  cardBin: string | null;
  /** Non-reversed redemptions per promotion id. */
  usage: ReadonlyMap<string, { farm: number; user: number }>;
  now: Date;
}

/**
 * D-72: the buyer's membership benefits that change the price (from wallet-service). BL-02 order:
 * list → membership → offers. null = not a member, programme off, or wallet-service unreachable.
 */
export interface MembershipPricing {
  tierCode: string;
  programVersion: number;
  /** PRICE_DISCOUNT_PCT on every line's list price (0 = none). */
  discountBp: BasisPoints;
  /** FREE_FREIGHT: freight waived when the items after discounts reach `minOrder` (0 = always). */
  freeFreight: { minOrder: Paise } | null;
}

export interface PricingConfig {
  sellerStateCode: string;
  /** Freight charged when any line needs the cold chain (CC_REF / CC_FRZ). */
  coldChainFreight: Paise;
  /** Freight otherwise. */
  standardFreight: Paise;
  freightGstRate: BasisPoints;
  freightSacCode: string;
}

export type ReasonCode =
  | 'INACTIVE'
  | 'NOT_STARTED'
  | 'EXPIRED'
  | 'USAGE_EXHAUSTED'
  | 'FARM_LIMIT'
  | 'USER_LIMIT'
  | 'ACCOUNT_TYPE'
  | 'PRODUCTION_TYPE'
  | 'FARM_CATEGORY'
  | 'FARM_HISTORY'
  | 'REGION'
  | 'PAYMENT_METHOD'
  | 'MEMBER_ONLY'
  | 'MIN_ORDER';

export type Eligibility =
  { ok: true } | { ok: false; reasonCode: ReasonCode; message: string; amountToUnlock?: Paise };

/** Per-line result of the waterfall (all paise). */
export interface PricedLine {
  variantId: string;
  sku: string;
  name: string;
  qty: number;
  unitPrice: Paise;
  priceSource: PriceSource;
  /** List unit price before the member price (= unitPrice when none applied). */
  listUnitPrice: Paise;
  /** (list − member) × qty: the membership saving on this line. */
  memberDiscount: Paise;
  lineGross: Paise;
  lineOfferDiscount: Paise;
  lineOfferPromotionIds: string[];
  /** Units sold at a bundle price (never in the coupon / bonus base). */
  pairedQty: number;
  couponDiscount: Paise;
  autoBonusDiscount: Paise;
  taxableValue: Paise;
  hsnCode: string;
  gstRate: BasisPoints;
  cgst: Paise;
  sgst: Paise;
  igst: Paise;
  lineTotal: Paise;
  /** Exact share of every promotion on this line (line offers, coupon, bonus). Σ = discounts. */
  allocations: { promotionId: string; amount: Paise }[];
}

export interface GstGroup {
  hsnCode: string;
  rate: BasisPoints;
  taxable: Paise;
  cgst: Paise;
  sgst: Paise;
  igst: Paise;
}

export interface AppliedPromotion {
  promotionId: string;
  code: string | null;
  title: string;
  kind: PromoKind;
  discount: Paise;
}

export interface Invoice {
  itemSubtotal: Paise;
  lineOfferDiscount: Paise;
  couponDiscount: Paise;
  autoBonusDiscount: Paise;
  taxableAmount: Paise;
  freight: Paise;
  freightDiscount: Paise;
  freightTaxable: Paise;
  freightGst: Paise;
  gstByHsn: GstGroup[];
  cgst: Paise;
  sgst: Paise;
  igst: Paise;
  gstTotal: Paise;
  interState: boolean;
  totalSavings: Paise;
  finalPayable: Paise;
  /**
   * D-72: what membership saved; null = none. priceDiscount is already in the lower unit prices
   * (itemSubtotal is at member prices); freightDiscount is part of `freightDiscount`.
   */
  membership: {
    tierCode: string;
    programVersion: number;
    priceDiscount: Paise;
    freightDiscount: Paise;
  } | null;
  /** D-80: the engine's fee breakdown; absent = the env freight rule priced it. */
  delivery?: DeliveryFee;
}
