import {
  AppError,
  ErrorCode,
  NotFoundError,
  ValidationError,
  type ValidationIssue,
} from '@farmx/common/errors';
import type { AuthUser } from '@farmx/common/types';
import { orderKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import {
  type BuyerContext,
  type MembershipPricing,
  type PricingConfig,
  type PricingLine,
  type WaterfallInput,
  evaluateOffers,
  priceCart,
  toBasisPoints,
  toPaise,
} from '../pricing/index.js';
import { type FarmFacts, type VariantFacts, isSellable } from '../projections/index.js';
import { UpstreamRefusal } from '../../adapters/internal-clients.js';
import type { DeliveryTo, OffersInput, PreviewInput } from './offers.types.js';
import { offersView, previewView } from './offers.views.js';

type Deps = Pick<
  Cradle,
  | 'projectionsService'
  | 'promotionsService'
  | 'deliveryService'
  | 'walletClient'
  | 'addressClient'
  | 'config'
  | 'redis'
  | 'logger'
>;

/** D-80 cart reads: membership answers within 150 ms or the cart is priced without it. */
const CART_TIMEOUT_MS = 150;

interface LoadOptions {
  /** Cart read: short timeout, priced without membership when it is slow. */
  fast?: boolean;
  /** Checkout: the order id a counted member delivery is booked under. */
  checkoutId?: string;
}

/** D-72: the buyer's membership as pricing and checkout see it. */
export interface MemberContext {
  /** ACTIVE = programme live (any tier); NONE = off; UNAVAILABLE = wallet-service unreachable. */
  status: 'ACTIVE' | 'NONE' | 'UNAVAILABLE';
  tierCode: string | null;
  /** A paying tier (rank > 0): member-only offers apply. */
  isMember: boolean;
  /** PRIORITY_FULFILMENT: the order ships as a warehouse PRIORITY shipment. */
  priority: boolean;
  pricing: MembershipPricing | null;
}

const NO_MEMBER: Omit<MemberContext, 'status'> = {
  tierCode: null,
  isMember: false,
  priority: false,
  pricing: null,
};

/** Same normalisation as stored codes (trim + UPPERCASE); empty → no coupon. */
const normalizeCode = (code: string | undefined): string | null => {
  const c = code?.trim().toUpperCase() ?? '';
  return c === '' ? null : c;
};

/**
 * "Offers for this order" and "Billing details & tax invoice". Prices are always re-read from the
 * projections on the server (client amounts are never trusted). Both answers are ADVISORY: limits
 * are re-checked inside the checkout transaction (Step 2) [R7].
 */
export class OffersService {
  constructor(private readonly deps: Deps) {}

  /** Public coupons page, Redis-cached for 60 s per category filter (fail-open when Redis is down). */
  async publicOffers(categoryId?: string) {
    const { redis, logger, promotionsService } = this.deps;
    const key = orderKeys.publicOffers(categoryId ?? 'all');
    try {
      const hit = await redis.get(key);
      if (hit !== null)
        return JSON.parse(hit) as Awaited<ReturnType<typeof promotionsService.publicList>>;
    } catch (err) {
      logger.warn({ err }, 'public offers cache unavailable');
    }
    const list = await promotionsService.publicList(new Date(), categoryId);
    await redis.set(key, JSON.stringify(list), 'EX', 60).catch(() => undefined);
    return list;
  }

  async offers(user: AuthUser, input: OffersInput) {
    const { pricing } = await this.load(user, input);
    return offersView(evaluateOffers(pricing));
  }

  /**
   * Cart screen: offers + full bill for the cart lines in one pass. The cart already read the
   * variants (passed in, no second read) and sends only sellable lines.
   */
  async forCart(
    user: AuthUser,
    input: OffersInput,
    variants: readonly VariantFacts[],
    delivery?: DeliveryTo,
  ) {
    const { pricing, farm, member } = await this.load(user, input, variants, delivery, {
      fast: true,
    });
    const result = evaluateOffers(pricing);
    return {
      offers: offersView(result),
      bill: previewView(
        result.pricing,
        farm,
        false,
        this.sellerState(pricing),
        member,
        delivery?.stateCode,
      ),
    };
  }

  /** D-80: state of the fee warehouse, else of the company GSTIN. */
  private sellerState(p: Pick<WaterfallInput, 'delivery'>): string {
    return p.delivery?.stateCode ?? this.deps.config.SELLER_STATE_CODE;
  }

  async preview(user: AuthUser, input: PreviewInput) {
    const delivery =
      input.addressId === undefined ? undefined : await this.deliveryOf(user.id, input.addressId);
    const { pricing, farm, member } = await this.load(user, input, undefined, delivery);
    return previewView(
      priceCart(pricing),
      farm,
      input.billToGst,
      this.sellerState(pricing),
      member,
      delivery?.stateCode,
    );
  }

  /** Checkout: the same server-side pricing as the preview, returned raw (result + facts). */
  async priceForCheckout(
    user: AuthUser,
    input: PreviewInput,
    delivery: DeliveryTo,
    checkoutId: string,
  ) {
    const { pricing, farm, variants, member } = await this.load(user, input, undefined, delivery, {
      checkoutId,
    });
    return { result: priceCart(pricing), farm, variants, member };
  }

  /** D-80 preview: the saved address's PIN and state (normal timeout; unknown → 422). */
  private async deliveryOf(userId: string, addressId: string): Promise<DeliveryTo> {
    try {
      const a = await this.deps.addressClient.snapshot(userId, addressId);
      if (!a.deleted) return { stateCode: a.stateCode, pinCode: a.pinCode };
    } catch (err) {
      if (!(err instanceof UpstreamRefusal && err.status === 404)) throw err;
    }
    throw new ValidationError([{ path: 'body.addressId', message: 'unknown address' }]);
  }

  /**
   * D-72 membership benefits from wallet-service. Unreachable → priced at the list price, so a
   * wallet outage never blocks a checkout; checkout's `expectedTotal` shows a member the change.
   */
  private async member(userId: string, how: LoadOptions): Promise<MemberContext> {
    try {
      const m = await this.deps.walletClient.membership(
        userId,
        how.fast === true ? { timeoutMs: CART_TIMEOUT_MS } : undefined,
        how.checkoutId,
      );
      if (!m.launched || m.tierCode === null || m.programVersion === null)
        return { status: 'NONE', ...NO_MEMBER };
      const pct = m.benefits.find((b) => b.type === 'PRICE_DISCOUNT_PCT');
      const freight = m.benefits.find((b) => b.type === 'FREE_FREIGHT');
      return {
        status: 'ACTIVE',
        tierCode: m.tierCode,
        isMember: m.rank > 0,
        priority: m.benefits.some((b) => b.type === 'PRIORITY_FULFILMENT'),
        pricing: {
          tierCode: m.tierCode,
          programVersion: m.programVersion,
          discountBp: pct?.percentBp ?? 0,
          freeFreight:
            freight === undefined
              ? null
              : {
                  mode: freight.deliveryMode ?? 'FREE',
                  percentBp: freight.percentBp ?? 0,
                  feePaise: freight.amountPaise ?? 0,
                  minOrder: freight.minOrderPaise ?? 0,
                  maxGrams: freight.maxWeightGrams ?? null,
                  maxKm: freight.maxDistanceKm ?? null,
                  coldBp: freight.coldPercentBp ?? 0,
                  left:
                    freight.quantity == null
                      ? null
                      : (m.usage?.find((u) => u.type === 'FREE_FREIGHT')?.remaining ?? 0),
                  afterQuotaBp: freight.afterQuotaPercentBp ?? 0,
                },
        },
      };
    } catch (err) {
      this.deps.logger.warn({ err, userId }, 'membership lookup failed; priced at list (D-72)');
      return { status: 'UNAVAILABLE', ...NO_MEMBER };
    }
  }

  private async load(
    user: AuthUser,
    input: OffersInput,
    preloaded?: readonly VariantFacts[],
    delivery?: DeliveryTo,
    how: LoadOptions = {},
  ): Promise<{
    pricing: WaterfallInput;
    farm: FarmFacts;
    variants: readonly VariantFacts[];
    member: MemberContext;
  }> {
    const { projectionsService, promotionsService, config } = this.deps;
    const now = new Date();
    // [R5] Own, ACTIVE farm only; anything else is indistinguishable from "does not exist".
    const farm = await projectionsService.farm(input.farmId);
    if (farm?.ownerUserId !== user.id || farm.status !== 'ACTIVE') throw new NotFoundError('Farm');

    const [variants, promotions, farmOrderCount, member, deliveryContext] = await Promise.all([
      preloaded ?? projectionsService.variants(input.lines.map((l) => l.variantId)),
      promotionsService.activeForPricing(now),
      promotionsService.farmOrderCount(farm.farmId),
      this.member(user.id, how),
      // D-80: the delivery address PIN, else the farm PIN (local read models, no HTTP).
      this.deps.deliveryService.context(delivery?.pinCode ?? farm.pinCode, farm.category),
    ]);
    const byId = new Map(variants.map((v) => [v.variantId, v]));
    const issues: ValidationIssue[] = [];
    const lines: PricingLine[] = [];
    input.lines.forEach((l, i) => {
      const v = byId.get(l.variantId);
      if (!isSellable(v)) {
        issues.push({
          path: `body.lines[${String(i)}].variantId`,
          message: 'is not available for sale (inactive, or price / HSN / GST rate missing)',
        });
        return;
      }
      lines.push({
        variantId: v.variantId,
        productId: v.productId,
        sku: v.sku ?? '',
        name: v.name ?? '',
        categoryId: v.categoryId,
        categoryPath: v.categoryPath,
        brandId: v.brandId,
        qty: l.qty,
        // List price; the engine applies the member price (D-72). Volume tiers: Future.
        unitPrice: toPaise(v.sellingPrice),
        priceSource: 'LIST',
        hsnCode: v.hsnCode,
        gstRate: toBasisPoints(v.gstRate),
        temperatureClass: v.temperatureClass,
        shipping: {
          grams: v.weightGrams,
          lengthMm: v.lengthMm,
          widthMm: v.widthMm,
          heightMm: v.heightMm,
        },
      });
    });
    if (issues.length > 0)
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Some items are not available for sale', 422, {
        details: { reason: 'VARIANT_NOT_SELLABLE', issues },
      });

    const usage = await promotionsService.usage(
      promotions.map((p) => p.id),
      farm.farmId,
      user.id,
    );
    const buyer: BuyerContext = {
      farmId: farm.farmId,
      userId: user.id,
      gstin: farm.gstin,
      farmCategory: farm.category,
      productionTypes: farm.productionTypes,
      stateCode: farm.stateCode,
      territoryCode: farm.territoryCode,
      pinCode: farm.pinCode,
      deliveryStateCode: delivery?.stateCode ?? null,
      farmOrderCount,
      // D-72: a paying tier (rank > 0) unlocks member-only offers.
      isMember: member.isMember,
      paymentMethod: input.paymentMethod ?? null,
      bankCode: input.bankCode ?? null,
      cardBin: input.cardBin ?? null,
      usage,
      now,
    };
    const pricingConfig: PricingConfig = {
      sellerStateCode: config.SELLER_STATE_CODE,
      coldChainFreight: toPaise(config.FREIGHT_COLD_CHAIN),
      standardFreight: toPaise(config.FREIGHT_STANDARD),
      freightGstRate: toBasisPoints(config.FREIGHT_GST_RATE),
      freightSacCode: config.FREIGHT_SAC_CODE,
    };
    return {
      farm,
      variants,
      member,
      pricing: {
        lines,
        membership: member.pricing,
        promotions,
        buyer,
        config: pricingConfig,
        couponCode: normalizeCode(input.couponCode),
        applyBundleIds: input.applyBundleIds ?? [],
        delivery: deliveryContext,
      },
    };
  }
}
