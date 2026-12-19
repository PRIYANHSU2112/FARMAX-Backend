import { ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { WalletConfig } from '../config/index.js';

/** order-service `/internal/orders/loyalty-facts` row (D-71 backfill). */
export interface LoyaltyFact {
  orderId: string;
  orderNo: string;
  userId: string;
  placedAt: string;
  deliveredAt: string;
  paidPaise: number;
  refundedPaise: number;
  refunds: { refundId: string; amountPaise: number; at: string }[];
}

/** auth-service `/internal/users/:id/contact` (the fields the referral feature reads). */
export interface UserContactView {
  id: string;
  fullName: string | null;
  phone: string | null;
}

/**
 * D-71 hidden reads in order / auth / farm services (shared token, never through the gateway).
 * Always called OUTSIDE a transaction; any failure is 503 so the client retries. A 404 (unknown or
 * deleted user) is `null`.
 */
export class LoyaltyClient {
  constructor(private readonly deps: { config: WalletConfig; logger: Logger }) {}

  loyaltyFacts(
    placedFrom: Date,
    cursor: string | null,
  ): Promise<{ facts: LoyaltyFact[]; nextCursor: string | null }> {
    const q = new URLSearchParams({ placedFrom: placedFrom.toISOString(), limit: '200' });
    if (cursor !== null) q.set('cursor', cursor);
    return this.must(
      this.deps.config.ORDER_SERVICE_URL,
      `/internal/orders/loyalty-facts?${q.toString()}`,
    );
  }

  /** D-80: order id → status (unknown ids are absent). At most 200 ids. */
  async orderStatuses(ids: readonly string[]): Promise<Map<string, string>> {
    const rows = await this.must<{ id: string; status: string }[]>(
      this.deps.config.ORDER_SERVICE_URL,
      `/internal/orders/status?ids=${ids.join(',')}`,
    );
    return new Map(rows.map((r) => [r.id, r.status]));
  }

  orderHistory(
    userId: string,
  ): Promise<{ openOrPastOrders: number; firstPlacedAt: string | null }> {
    return this.must(
      this.deps.config.ORDER_SERVICE_URL,
      `/internal/orders/users/${userId}/order-history`,
    );
  }

  risk(userId: string): Promise<{ createdAt: string; deviceHashes: string[] } | null> {
    return this.get(this.deps.config.AUTH_SERVICE_URL, `/internal/users/${userId}/risk`);
  }

  contact(userId: string): Promise<UserContactView | null> {
    return this.get(this.deps.config.AUTH_SERVICE_URL, `/internal/users/${userId}/contact`);
  }

  ownerIdentity(userId: string): Promise<{ gstins: string[]; panHashes: string[] }> {
    return this.must(
      this.deps.config.FARM_SERVICE_URL,
      `/internal/farms/owners/${userId}/identity`,
    );
  }

  private async must<T>(base: string, path: string): Promise<T> {
    const value = await this.get<T>(base, path);
    if (value === null)
      throw new ServiceUnavailableError('A FarmX service is unavailable; try again');
    return value;
  }

  private async get<T>(base: string, path: string): Promise<T | null> {
    const token = this.deps.config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined)
      throw new ServiceUnavailableError(
        'Internal calls are not configured (INTERNAL_SERVICE_TOKEN)',
      );
    for (let attempt = 1; ; attempt += 1) {
      try {
        const res = await fetch(`${base}${path}`, {
          headers: { [INTERNAL_TOKEN_HEADER]: token },
          signal: AbortSignal.timeout(3_000),
        });
        if (res.status === 404) return null;
        if (res.ok) return ((await res.json()) as { data: T }).data;
        if (res.status < 500 || attempt >= 2) throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        if (attempt >= 2) {
          this.deps.logger.warn({ err, path: path.split('?')[0] }, 'internal loyalty read failed');
          throw new ServiceUnavailableError('A FarmX service is unavailable; try again', {
            cause: err,
          });
        }
      }
    }
  }
}
