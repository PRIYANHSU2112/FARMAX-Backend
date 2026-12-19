import { AppError, ErrorCode, NotFoundError, ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';
import { type Cache, callKeys } from '@farmx/infra/redis';

import type { CallConfig } from '../config/index.js';

/**
 * Service-to-service reads (`/internal/*`, shared token, never through the gateway).
 * Called ONLY before a DB transaction opens (D-53: no network inside transactions).
 * Timeout 2 s, one retry on a network error / 5xx; 404 → null; other 4xx → passed through.
 */
class InternalHttp {
  constructor(
    private readonly baseUrl: string,
    private readonly name: string,
    private readonly deps: { config: Readonly<CallConfig>; logger: Logger },
  ) {}

  get<T>(path: string): Promise<T | null> {
    return this.call<T>('GET', path);
  }

  /** 404 → null; 409 / 422 / 403 pass through with the upstream reason (D-79 P9 order / OTP refusals). */
  async call<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
    timeoutMs = 2_000,
  ): Promise<T | null> {
    const token = this.deps.config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined)
      throw new ServiceUnavailableError(`${this.name} is not configured (INTERNAL_SERVICE_TOKEN)`);
    for (let attempt = 1; ; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}${path}`, {
          method,
          headers: {
            [INTERNAL_TOKEN_HEADER]: token,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        // A POST is retried only when the upstream is idempotent on its key (callers pass one).
        if (attempt < 2 && method === 'GET') continue;
        this.deps.logger.warn({ err, service: this.name, path }, 'internal call failed');
        throw new ServiceUnavailableError(`${this.name} is unavailable; try again`, { cause: err });
      }
      if (res.status === 404) return null;
      const json = (await res.json().catch(() => ({}))) as {
        data?: T;
        error?: { code?: string; message?: string; details?: Record<string, unknown> };
      };
      if (res.ok) return json.data ?? null;
      if (res.status >= 500 && attempt < 2 && method === 'GET') continue;
      if (res.status >= 500 || res.status === 429)
        throw new ServiceUnavailableError(`${this.name} is unavailable; try again`);
      const passThrough = res.status === 409 || res.status === 422 || res.status === 403;
      throw new AppError(
        passThrough
          ? ((json.error?.code as ErrorCode | undefined) ?? ErrorCode.CONFLICT)
          : ErrorCode.BAD_REQUEST,
        json.error?.message ?? `${this.name} refused the request`,
        passThrough ? res.status : 400,
        passThrough && json.error?.details !== undefined
          ? { details: json.error.details }
          : undefined,
      );
    }
  }
}

// ── product-service ──

/** The fields of product-service's storefront card that call-service uses. */
export interface ProductCard {
  id: string;
  name: string;
  slug: string;
  categoryId: string;
  brand: { id: string; name: string };
  imageUrl: string | null;
  isColdChain: boolean;
  isPrescriptionRequired: boolean;
  /** Published, active, not deleted, category visible. */
  available: boolean;
}

export class ProductClient {
  private readonly http: InternalHttp;

  constructor(
    private readonly deps: { config: Readonly<CallConfig>; logger: Logger; cache: Cache },
  ) {
    this.http = new InternalHttp(deps.config.PRODUCT_SERVICE_URL, 'product-service', deps);
  }

  /** Storefront card (cached 60 s). Throws 404 when unknown or not sellable. */
  async card(productId: string): Promise<ProductCard> {
    const cards = await this.deps.cache.getOrSet(
      callKeys.productCard(productId),
      60,
      async () =>
        (await this.http.get<ProductCard[]>(
          `/internal/products/cards?ids=${encodeURIComponent(productId)}`,
        )) ?? [],
    );
    const card = cards.find((c) => c.id === productId);
    if (!card?.available) throw new NotFoundError('Product');
    return card;
  }
}

// ── catalog-service ──

export class CatalogClient {
  private readonly http: InternalHttp;

  constructor(
    private readonly deps: { config: Readonly<CallConfig>; logger: Logger; cache: Cache },
  ) {
    this.http = new InternalHttp(deps.config.CATALOG_SERVICE_URL, 'catalog-service', deps);
  }

  /**
   * Root → self category ids (cached 10 min). Degrades to `[categoryId]` when catalog is down:
   * matching then only misses experts tagged with a parent category.
   */
  async pathIds(categoryId: string): Promise<string[]> {
    try {
      const context = await this.deps.cache.getOrSet(callKeys.categoryPath(categoryId), 600, () =>
        this.http.get<{ pathIds: string[] }>(
          `/internal/catalog/categories/${encodeURIComponent(categoryId)}/context`,
        ),
      );
      return context?.pathIds.length ? context.pathIds : [categoryId];
    } catch (err) {
      this.deps.logger.warn({ err, categoryId }, 'category path unavailable; exact match only');
      return [categoryId];
    }
  }
}

// ── farm-service ──

/** The fields of farm-service's FarmView that call-service uses (never sent to clients raw). */
export interface FarmView {
  id: string;
  farmCode: string | null;
  name: string;
  category: string;
  status: string;
  productionTypes: string[];
  totalBirdCapacity: number | null;
  owner: { userId: string; fullName: string };
  location: {
    territoryCode: string | null;
    districtName: string | null;
    village: string | null;
  } | null;
}

export class FarmClient {
  private readonly http: InternalHttp;

  constructor(
    private readonly deps: { config: Readonly<CallConfig>; logger: Logger; cache: Cache },
  ) {
    this.http = new InternalHttp(deps.config.FARM_SERVICE_URL, 'farm-service', deps);
  }

  /**
   * The caller's ACTIVE farm (cached 60 s). Someone else's farm answers 404, exactly like a
   * missing one (existence is never revealed).
   */
  async ownedActive(farmId: string, userId: string): Promise<FarmView> {
    const farm = await this.deps.cache.getOrSet(callKeys.farm(farmId), 60, () =>
      this.http.get<FarmView>(`/internal/farms/${encodeURIComponent(farmId)}`),
    );
    if (farm?.owner.userId !== userId) throw new NotFoundError('Farm');
    if (farm.status !== 'ACTIVE')
      throw new AppError(ErrorCode.CONFLICT, 'Farm is not active', 409, {
        details: { reason: 'FARM_NOT_ACTIVE' },
      });
    return farm;
  }
}

// ── auth-service ──

export class AuthDirectory {
  private readonly http: InternalHttp;

  constructor(deps: { config: Readonly<CallConfig>; logger: Logger }) {
    this.http = new InternalHttp(deps.config.AUTH_SERVICE_URL, 'auth-service', deps);
  }

  /** True when the auth user exists (expert onboarding). */
  async userExists(userId: string): Promise<boolean> {
    return (
      (await this.http.get<object>(`/internal/users/${encodeURIComponent(userId)}/contact`)) !==
      null
    );
  }

  /** D-79 P9: name + phone of one user (the farmer's number is revealed only to the assigned rep, audited). */
  contact(userId: string): Promise<UserContact | null> {
    return this.http.get<UserContact>(`/internal/users/${encodeURIComponent(userId)}/contact`);
  }

  /** D-79 P9: names of ≤ 100 users (rep names on leads). Unreachable → empty (names show as null). */
  async names(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    try {
      const res = await this.http.call<{ contacts: UserContact[] }>(
        'POST',
        '/internal/users/contacts',
        { ids: [...new Set(ids)].slice(0, 100) },
        800,
      );
      return new Map((res?.contacts ?? []).map((c) => [c.id, c.fullName]));
    } catch {
      return new Map();
    }
  }

  /** D-79 P9 assisted order: OTP to the farmer's own mobile with the order context in the SMS. */
  async sendOrderOtp(
    userId: string,
    context: { rep: string; product: string; qty: number; amount: string },
  ): Promise<{ sentTo: string; resendInSeconds?: number }> {
    const res = await this.http.call<{ sentTo: string; resendInSeconds?: number }>(
      'POST',
      '/internal/access/user-otp/send',
      { userId, purpose: 'assisted_order', context },
    );
    if (res === null) throw new NotFoundError('Farmer');
    return res;
  }

  async verifyOrderOtp(userId: string, code: string): Promise<string> {
    const res = await this.http.call<{ result: string }>(
      'POST',
      '/internal/access/user-otp/verify',
      { userId, purpose: 'assisted_order', code },
    );
    return res?.result ?? 'invalid';
  }
}

export interface UserContact {
  id: string;
  userType: string;
  status: string;
  fullName: string;
  phone: string | null;
  phoneVerified: boolean;
}

// ── D-79 P9: product-service vendor supply, order-service pricing / orders, user-service address ──

export interface VendorItem {
  variantId: string;
  productId: string;
  name: string;
  pack: string;
  priceTiers: { label: string; minQty: number; price: string }[];
}

export class VendorSupplyClient {
  private readonly http: InternalHttp;

  constructor(
    private readonly deps: { config: Readonly<CallConfig>; logger: Logger; cache: Cache },
  ) {
    this.http = new InternalHttp(deps.config.PRODUCT_SERVICE_URL, 'product-service', deps);
  }

  /** The vendor's first supplied pack of a product (cached 60 s); null when it supplies none. */
  async packOf(vendorId: string, productId: string): Promise<string | null> {
    const items = await this.deps.cache.getOrSet(
      callKeys.keyspace.key('vendor-items', vendorId),
      60,
      async () =>
        (
          (await this.http.get<{ variantId: string; productId: string }[]>(
            `/internal/products/vendor-supply/${vendorId}/items`,
          )) ?? []
        ).map((i) => ({ variantId: i.variantId, productId: i.productId })),
    );
    return items.find((i) => i.productId === productId)?.variantId ?? null;
  }

  /** One supplied pack: name, pack text and published price tiers (cached 60 s); null = not supplied. */
  item(vendorId: string, variantId: string): Promise<VendorItem | null> {
    return this.deps.cache.getOrSet(
      callKeys.keyspace.key('vendor-item', vendorId, variantId),
      60,
      () =>
        this.http.get<VendorItem>(
          `/internal/products/vendor-supply/${vendorId}/items/${variantId}`,
        ),
    );
  }
}

export interface OrderQuote {
  lines: { variantId: string; qty: number; unitPrice: string; lineTotal: string }[];
  invoice: { finalPayable: string };
}

export interface DirectOrder {
  order: { id: string; orderNo: string; status: string; paymentDueAt: string | null };
  payment: unknown;
  replayed: boolean;
}

export class OrderClient {
  private readonly http: InternalHttp;

  constructor(deps: { config: Readonly<CallConfig>; logger: Logger }) {
    this.http = new InternalHttp(deps.config.ORDER_SERVICE_URL, 'order-service', deps);
  }

  /**
   * The farmer's own checkout price for these lines (list → membership → offers → delivery fee to
   * `addressId`, else the farm PIN); nothing is held.
   */
  async quote(
    userId: string,
    farmId: string,
    variantId: string,
    qty: number,
    addressId?: string,
  ): Promise<OrderQuote> {
    const q = await this.http.call<OrderQuote>('POST', '/internal/orders/quote', {
      userId,
      farmId,
      lines: [{ variantId, qty }],
      ...(addressId === undefined ? {} : { addressId }),
    });
    if (q === null) throw new ServiceUnavailableError('Pricing is unavailable; try again');
    return q;
  }

  /**
   * The order itself (prepaid, admin-confirmed like any checkout); idempotent on `key`.
   * `expectedTotal` = the total the farmer confirmed (D-80: a different total → 409 TOTAL_CHANGED).
   */
  async place(input: {
    userId: string;
    farmId: string;
    addressId: string;
    key: string;
    lines: { variantId: string; qty: number }[];
    expectedTotal: string;
  }): Promise<DirectOrder> {
    const r = await this.http.call<DirectOrder>('POST', '/internal/orders/direct', input, 8_000);
    if (r === null) throw new ServiceUnavailableError('Orders are unavailable; try again');
    return r;
  }
}

export class VendorDirectory {
  private readonly http: InternalHttp;

  constructor(deps: { config: Readonly<CallConfig>; logger: Logger }) {
    this.http = new InternalHttp(deps.config.VENDOR_SERVICE_URL, 'vendor-service', deps);
  }

  /** Vendor status (ACTIVE / INACTIVE …); null = no such vendor (an advertiser not linked yet). */
  async status(vendorId: string): Promise<string | null> {
    return (await this.scope(vendorId))?.status ?? null;
  }

  /** Trade name for staff screens (SLA board); null = unknown vendor. */
  async name(vendorId: string): Promise<string | null> {
    return (await this.scope(vendorId))?.tradeName ?? null;
  }

  private scope(vendorId: string) {
    return this.http.call<{ status: string; tradeName: string }>(
      'GET',
      `/internal/vendor-profiles/${vendorId}/scope`,
      undefined,
      800,
    );
  }
}

export class AddressClient {
  private readonly http: InternalHttp;

  constructor(deps: { config: Readonly<CallConfig>; logger: Logger }) {
    this.http = new InternalHttp(deps.config.USER_SERVICE_URL, 'user-service', deps);
  }

  /** The farmer's default (else newest) address; null when they have none. */
  defaultOf(userId: string): Promise<{ addressId: string; formatted: string } | null> {
    return this.http.get(`/internal/users/${encodeURIComponent(userId)}/addresses/default`);
  }
}
