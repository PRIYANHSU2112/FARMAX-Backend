/**
 * Event contracts for the base selling price. PUBLISHED by product-service (D-83, admin sets the
 * price of a variant) until a pricing-service exists. Consumers: product-service (price projection
 * for listings), order-service (cart / checkout), warehouse-service (stock value), ads-service.
 */
import type { EventEnvelope } from '../envelope.js';

export const PRICING_EVENTS = {
  priceChanged: 'pricing.price_changed.v1',
} as const;

export type PricingEventType = (typeof PRICING_EVENTS)[keyof typeof PRICING_EVENTS];

/** Base selling price of one variant (volume tiers / territory prices stay in pricing-service). */
export interface PriceChangedV1 {
  variantId: string;
  /** Decimal string, e.g. "1150.00". */
  sellingPrice: string;
  currency: 'INR';
  effectiveFrom: string;
  /** Monotonic per variant. */
  sequence: number;
}

export interface PricingEventMap {
  'pricing.price_changed.v1': PriceChangedV1;
}

export type PricingEvent<T extends PricingEventType = PricingEventType> = EventEnvelope<
  T,
  PricingEventMap[T]
>;
