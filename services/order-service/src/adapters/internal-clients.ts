import { AppError, ErrorCode, ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { OrderConfig } from '../config/index.js';

/**
 * Service-to-service HTTP (`/internal/*`, shared token, never through the gateway). Every call
 * here is idempotent on the other side (keys = order id), so a network failure is retried once;
 * a still-unknown outcome surfaces as 503 and is resolved by a retry or the stuck-orders job.
 */

/** A 4xx answer from another service: its business reason travels with it. */
export class UpstreamRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: unknown,
  ) {
    super(message);
    this.name = 'UpstreamRefusal';
  }

  get reason(): string | undefined {
    return (this.details as { reason?: string } | undefined)?.reason;
  }

  /** Re-throw to OUR caller with the same status / code / details. */
  toAppError(): AppError {
    const code = (Object.values(ErrorCode) as string[]).includes(this.code)
      ? (this.code as ErrorCode)
      : ErrorCode.CONFLICT;
    return new AppError(code, this.message, this.status, { details: this.details });
  }
}

type Method = 'GET' | 'POST';

class InternalHttp {
  constructor(
    private readonly baseUrl: string,
    private readonly name: string,
    private readonly deps: { config: OrderConfig; logger: Logger },
  ) {}

  async call<T>(
    method: Method,
    path: string,
    /** `once`: no retry (cart reads with a short timeout, D-80). */
    o: { body?: object; idempotencyKey?: string; timeoutMs?: number; once?: boolean } = {},
  ): Promise<T> {
    const token = this.deps.config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined)
      throw new ServiceUnavailableError(`${this.name} is not configured (INTERNAL_SERVICE_TOKEN)`);
    const tries = o.once === true ? 1 : 2;
    for (let attempt = 1; ; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}${path}`, {
          method,
          headers: {
            [INTERNAL_TOKEN_HEADER]: token,
            ...(o.body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(o.idempotencyKey === undefined ? {} : { 'idempotency-key': o.idempotencyKey }),
          },
          ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
          signal: AbortSignal.timeout(o.timeoutMs ?? 4_000),
        });
      } catch (err) {
        if (attempt < tries) continue;
        this.deps.logger.warn({ err, service: this.name, path }, 'internal call failed');
        throw new ServiceUnavailableError(`${this.name} is unavailable; try again`, { cause: err });
      }
      const body = (await res.json().catch(() => ({}))) as {
        data?: T;
        error?: { code?: string; message?: string; details?: unknown };
      };
      if (res.ok) return body.data as T;
      if (res.status >= 500 || res.status === 429) {
        if (attempt < tries && res.status !== 429) continue;
        throw new ServiceUnavailableError(`${this.name} is unavailable; try again`);
      }
      throw new UpstreamRefusal(
        res.status,
        body.error?.code ?? 'CONFLICT',
        body.error?.message ?? `${this.name} refused the request`,
        body.error?.details,
      );
    }
  }
}

// ── inventory-service ──

export interface ReservationLine {
  warehouseId: string;
  variantId: string;
  qty: number;
}
/** One planned shipment: a warehouse × cold / normal items (D-80 P5). The cost is internal. */
export interface PlannedShipment {
  warehouseId: string;
  temperatureGroup: 'NORMAL' | 'COLD';
  roadKm: number | null;
  deliveryDays: number | null;
  costPaise: number | null;
  lines: { variantId: string; qty: number }[];
}

export interface Reservation {
  id: string;
  orderRef: string;
  status: string;
  lines: ReservationLine[];
  split?: boolean;
  plannedShipments?: PlannedShipment[];
}

/** inventory-service `POST /internal/inventory/availability` (D-80 cart stock at the PIN). */
export interface Availability {
  fulfillable: boolean;
  split: boolean;
  shipments: PlannedShipment[];
  shortfall: { variantId: string; requested: number; available: number }[];
}

export class InventoryClient {
  private readonly http: InternalHttp;

  constructor(deps: { config: OrderConfig; logger: Logger }) {
    this.http = new InternalHttp(deps.config.INVENTORY_SERVICE_URL, 'inventory-service', deps);
  }

  reserve(input: {
    orderId: string;
    pinCode: string;
    lines: { variantId: string; qty: number }[];
    ttlSeconds: number;
    routing?: {
      orderValue?: number;
      district?: string;
      stateCode?: string;
      lat?: number;
      lng?: number;
    };
    /** D-80: a warehouse without its own GSTIN may ship only from this GST state. */
    sellerStateCode?: string;
  }): Promise<Reservation> {
    return this.http.call('POST', '/internal/inventory/reservations', {
      idempotencyKey: `order-${input.orderId}`,
      body: {
        orderRef: input.orderId,
        pinCode: input.pinCode,
        lines: input.lines,
        ttlSeconds: input.ttlSeconds,
        ...(input.routing === undefined ? {} : { routing: input.routing }),
        ...(input.sellerStateCode === undefined ? {} : { sellerStateCode: input.sellerStateCode }),
      },
    });
  }

  /**
   * D-80 cart: can the delivery PIN get these lines from a warehouse that can invoice? Read-only
   * (no hold). `shortfall[].available` = units deliverable there. 409 NOT_SERVICEABLE /
   * SELLER_STATE_CHANGED = no warehouse. One try with the caller's timeout.
   */
  availability(
    input: {
      pinCode: string;
      lines: { variantId: string; qty: number }[];
      sellerStateCode: string;
      routing?: {
        orderValue?: number;
        district?: string;
        stateCode?: string;
        lat?: number;
        lng?: number;
      };
    },
    timeoutMs: number,
  ): Promise<Availability> {
    return this.http.call('POST', '/internal/inventory/availability', {
      body: input,
      timeoutMs,
      once: true,
    });
  }

  byOrder(orderId: string): Promise<Reservation[]> {
    return this.http.call('GET', `/internal/inventory/reservations?orderRef=${orderId}`);
  }
}

// ── vet-service (D-63) ──

/**
 * vet-service prescription reservations. Called BEFORE the checkout transaction (idempotent per
 * checkoutRef + Rx line there): a refusal (RX_NOT_ACTIVE, RX_CAP_EXCEEDED) reaches the buyer as 409.
 */
export class VetClient {
  private readonly http: InternalHttp;

  constructor(deps: { config: OrderConfig; logger: Logger }) {
    this.http = new InternalHttp(deps.config.VET_SERVICE_URL, 'vet-service', deps);
  }

  reserve(input: {
    checkoutRef: string;
    farmId: string;
    userId: string;
    ttlSeconds: number;
    lines: { rxId: string; rxItemId: string; variantId: string; packs: number }[];
  }): Promise<{ checkoutRef: string; reserved: number }> {
    return this.http.call('POST', '/internal/vet/rx/reservations', { body: input });
  }

  release(checkoutRef: string, reason: string): Promise<{ released: number }> {
    return this.http.call('POST', `/internal/vet/rx/reservations/${checkoutRef}/release`, {
      body: { reason },
    });
  }
}

// ── payment-service ──

export interface PaymentCheckout {
  paymentId: string;
  paymentNo: string;
  status: string;
  provider: string;
  keyId: string;
  providerOrderId: string | null;
  amountPaise: number;
  amount: string;
  currency: string;
  expiresAt: string;
}

export interface PaymentState {
  id: string;
  status: string;
  capturedPaise: number;
}

export class PaymentClient {
  private readonly http: InternalHttp;

  constructor(deps: { config: OrderConfig; logger: Logger }) {
    this.http = new InternalHttp(deps.config.PAYMENT_SERVICE_URL, 'payment-service', deps);
  }

  /** Create or reuse the order's payment (one per order; "pay again" reuses its gateway order). */
  createForOrder(input: {
    orderId: string;
    orderNo: string;
    userId: string;
    amountPaise: number;
    expiresAt: Date;
    /** ONLINE (gateway) or WALLET (payment-service debits the wallet at once). */
    method: 'ONLINE' | 'WALLET';
  }): Promise<PaymentCheckout> {
    return this.http.call('POST', '/internal/payments', {
      body: { ...input, currency: 'INR', expiresAt: input.expiresAt.toISOString() },
    });
  }

  /** Stored totals of one payment (ledger reconciliation; no gateway call). */
  async totals(paymentId: string): Promise<{ capturedPaise: number; refundedPaise: number }> {
    const p = await this.http.call<{ capturedPaise: number; refundedPaise: number }>(
      'GET',
      `/internal/payments/${paymentId}`,
    );
    return { capturedPaise: p.capturedPaise, refundedPaise: p.refundedPaise };
  }

  /** Gateway refetch (lost-webhook guard before timing an order out). */
  liveStatus(paymentId: string): Promise<PaymentState> {
    return this.http.call('GET', `/internal/payments/${paymentId}/live-status`, {
      timeoutMs: 12_000,
    });
  }
}

// ── wallet-service ──

export interface WalletBalance {
  userId: string;
  balancePaise: number;
  status: 'ACTIVE' | 'FROZEN';
}

/** Wallet checkout pre-check only: the debit in payment-service stays authoritative (D-54). */
export class WalletClient {
  private readonly http: InternalHttp;

  constructor(deps: { config: OrderConfig; logger: Logger }) {
    this.http = new InternalHttp(deps.config.WALLET_SERVICE_URL, 'wallet-service', deps);
  }

  balance(userId: string): Promise<WalletBalance> {
    return this.http.call('GET', `/internal/wallet/balance/${userId}`, { timeoutMs: 3_000 });
  }

  /** D-72: the buyer's LIVE membership benefits (checkout pricing + priority). */
  membership(
    userId: string,
    fast?: { timeoutMs: number },
    /** D-80: this order's own counted delivery is left out of `usage` (checkout retry). */
    refId?: string,
  ): Promise<MemberBenefits> {
    const query = refId === undefined ? '' : `?refId=${refId}`;
    return this.http.call('GET', `/internal/membership/benefits/${userId}${query}`, {
      timeoutMs: fast?.timeoutMs ?? 3_000,
      once: fast !== undefined,
    });
  }

  /** D-80: use one of the member's counted deliveries for this order. Idempotent per order id. */
  consumeDelivery(userId: string, orderId: string): Promise<{ granted: boolean }> {
    return this.http.call('POST', '/internal/membership/benefits/consume', {
      body: { userId, type: 'FREE_FREIGHT', refId: orderId },
    });
  }

  /** D-80: give it back (failed checkout). Idempotent; nothing used → `released: false`. */
  releaseDelivery(orderId: string): Promise<{ released: boolean }> {
    return this.http.call('POST', '/internal/membership/benefits/release', {
      body: { type: 'FREE_FREIGHT', refId: orderId },
    });
  }
}

/** wallet-service `GET /internal/membership/benefits/:userId` (D-72). */
export interface MemberBenefits {
  launched: boolean;
  tierCode: string | null;
  /** 0 = base tier (not a paying-tier member). */
  rank: number;
  programVersion: number | null;
  benefits: {
    type: string;
    label: string;
    percentBp: number | null;
    minOrderPaise: number | null;
    // D-80 FREE_FREIGHT (absent from a wallet-service older than D-80).
    quantity?: number | null;
    amountPaise?: number | null;
    deliveryMode?: 'FREE' | 'PERCENT' | 'FIXED_FEE' | null;
    maxWeightGrams?: number | null;
    maxDistanceKm?: number | null;
    coldPercentBp?: number | null;
    afterQuotaPercentBp?: number | null;
  }[];
  usage?: { type: string; remaining: number }[];
}

// ── user-service ──

export interface AddressSnapshot {
  addressId: string;
  userId: string;
  version: number;
  deleted: boolean;
  formatted: string;
  contactName: string;
  contactPhone: string;
  line1: string;
  line2: string | null;
  landmark: string | null;
  village: string | null;
  mandal: string | null;
  district: string;
  stateCode: string;
  pinCode: string;
  latitude: number | null;
  longitude: number | null;
}

export class AddressClient {
  private readonly http: InternalHttp;

  constructor(deps: { config: OrderConfig; logger: Logger }) {
    this.http = new InternalHttp(deps.config.USER_SERVICE_URL, 'user-service', deps);
  }

  snapshot(
    userId: string,
    addressId: string,
    fast?: { timeoutMs: number },
  ): Promise<AddressSnapshot> {
    return this.http.call('GET', `/internal/users/${userId}/addresses/${addressId}`, {
      ...(fast === undefined ? {} : { timeoutMs: fast.timeoutMs, once: true }),
    });
  }
}
