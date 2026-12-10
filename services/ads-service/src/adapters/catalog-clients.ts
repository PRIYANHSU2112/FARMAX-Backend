import type { Logger } from '@farmx/common/logger';

import type { AdsConfig } from '../config/index.js';
import { type InternalTarget, callInternal, callInternalEnvelope } from './internal-http.js';

/** farm-service `/internal/farms/geo/territories`. */
export interface TerritoryTree {
  code: string;
  name: string;
  districtName: string;
  mandals: { mandalKey: string; name: string }[];
}

/** farm-service audience filters: places are a union, the rest narrow it. */
export interface AudienceFilter {
  territoryCodes: string[];
  mandalKeys: string[];
  pinCodes: string[];
  ageBands: string[];
  productionTypes: string[];
  includeB2c: boolean;
}

/** farm-service targeting of one customer (ad serving): live farms, oldest first. */
export interface FarmTargeting {
  ageBand: string | null;
  personalizedOffers: boolean;
  farms: {
    farmId: string;
    mandalKey: string | null;
    pinCode: string | null;
    productionTypes: string[];
    b2c: boolean;
    primaryNodeId: string | null;
    backupNodeId: string | null;
  }[];
}

/** order-service internal order (attribution): buyer, time and active lines. */
export interface InternalOrder {
  id: string;
  orderNo: string;
  userId: string;
  farmId: string;
  status: string;
  createdAt: string;
  lines: { variantId: string; qty: number; lineTotal: string }[];
}

export interface AudienceCount {
  reachable: number;
  optedOut: number;
  byMandal: { mandalKey: string; farms: number }[];
}

/** product-service card + every active pack (internal brand-cards). */
export interface BrandProduct {
  id: string;
  name: string;
  slug: string;
  categoryId: string;
  brand: { id: string; name: string };
  isPrescriptionRequired: boolean;
  imageUrl: string | null;
  priceRange: { min: string | null; max: string | null };
  variants: {
    id: string;
    name: string;
    isB2cEligible: boolean;
    mrp: string;
    /** null until pricing publishes a price (show MRP). */
    sellingPrice: string | null;
    isActive: boolean;
    /** Network stock (serving falls back to it until inventory reports per depot). */
    availability: { inStock: boolean };
  }[];
}

const target = (service: string, baseUrl: string, deps: { config: AdsConfig; logger: Logger }) => ({
  service,
  baseUrl,
  token: deps.config.INTERNAL_SERVICE_TOKEN,
  logger: deps.logger,
  timeoutMs: 3_000,
});

/** farm-service (D-73): audience picker tree + audience counts. Reads only. */
export class FarmClient {
  private readonly target: InternalTarget;

  constructor(deps: { config: AdsConfig; logger: Logger }) {
    this.target = target('farm-service', deps.config.FARM_SERVICE_URL, deps);
  }

  territories(): Promise<TerritoryTree[]> {
    return callInternal(this.target, 'GET', '/internal/farms/geo/territories');
  }

  audienceCount(filter: AudienceFilter): Promise<AudienceCount> {
    return callInternal(this.target, 'POST', '/internal/farms/audience/count', filter);
  }

  targeting(userId: string): Promise<FarmTargeting> {
    return callInternal(
      this.target,
      'GET',
      `/internal/farms/targeting/${encodeURIComponent(userId)}`,
    );
  }

  /** Depots (primary + backup) serving each mandal. */
  mandalNodes(mandalKeys: string[]): Promise<{ mandalKey: string; nodeIds: string[] }[]> {
    return callInternal(this.target, 'POST', '/internal/farms/geo/mandal-nodes', { mandalKeys });
  }
}

/** order-service (D-73 attribution): one order with its buyer and active lines. Reads only. */
export class OrderClient {
  private readonly target: InternalTarget;

  constructor(deps: { config: AdsConfig; logger: Logger }) {
    this.target = target('order-service', deps.config.ORDER_SERVICE_URL, deps);
  }

  order(orderId: string): Promise<InternalOrder> {
    return callInternal(this.target, 'GET', `/internal/orders/${encodeURIComponent(orderId)}`);
  }
}

/** product-service (D-73): the PUBLISHED products of an advertiser's brands. Reads only. */
export class ProductClient {
  private readonly target: InternalTarget;

  constructor(deps: { config: AdsConfig; logger: Logger }) {
    this.target = target('product-service', deps.config.PRODUCT_SERVICE_URL, deps);
  }

  async brandProducts(
    brandIds: readonly string[],
    page: { cursor?: string; limit: number },
    ids?: readonly string[],
  ): Promise<{ items: BrandProduct[]; nextCursor: string | null }> {
    const query = new URLSearchParams(brandIds.map((id): [string, string] => ['brandIds', id]));
    for (const id of ids ?? []) query.append('ids', id);
    query.set('limit', String(page.limit));
    if (page.cursor !== undefined) query.set('cursor', page.cursor);
    const res = await callInternalEnvelope(
      this.target,
      'GET',
      `/internal/products/brand-cards?${query.toString()}`,
    );
    return {
      items: res.data as BrandProduct[],
      nextCursor: (res.meta.nextCursor as string | null | undefined) ?? null,
    };
  }
}
