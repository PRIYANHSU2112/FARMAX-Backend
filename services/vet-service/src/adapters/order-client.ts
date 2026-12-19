import { AppError, ErrorCode, ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { VetConfig } from '../config/index.js';

/** The fields of order-service's internal order view that vet-service reads. */
export interface OrderView {
  id: string;
  orderNo: string;
  status: string;
  farmId: string;
  userId: string;
  placedAt: string;
  lines: { lineNo: number; variantId: string; sku: string; name: string; qty: number }[];
}

/**
 * order-service `GET /internal/orders/:id` (shared token, never through the gateway). Called only
 * BEFORE a transaction. 404 / 400 → null (the caller answers 404, exactly like another farm's
 * order). Anything else → 503: an order check never "allows" on error.
 */
export class OrderClient {
  constructor(private readonly deps: { config: Readonly<VetConfig>; logger: Logger }) {}

  /** "Add all to cart": prescription lines (rounded packs, linked to their Rx line). */
  addRxLines(
    userId: string,
    lines: { variantId: string; qty: number; rxId: string; rxItemId: string }[],
  ) {
    return this.call<{ cartId: string | null; cartVersion: number | null; lines: number }>(
      'POST',
      '/internal/cart/rx-lines',
      { userId, lines },
    );
  }

  /** D-80: what the cycle order will charge (price + delivery fee to the address); nothing is held. */
  quoteDirect(input: {
    userId: string;
    farmId: string;
    addressId: string;
    lines: { variantId: string; qty: number }[];
  }) {
    return this.call<{ invoice: { finalPayable: string } }>(
      'POST',
      '/internal/orders/quote',
      input,
    );
  }

  /**
   * An auto-repeat cycle order (explicit lines; idempotent per key = the cycle). `expectedTotal` =
   * the quoted total (D-80: required while the delivery fee engine is on; changed → 409).
   */
  placeDirect(input: {
    userId: string;
    farmId: string;
    addressId: string;
    key: string;
    lines: { variantId: string; qty: number; rxId: string; rxItemId: string }[];
    expectedTotal?: string;
  }) {
    return this.call<{
      order: { id: string; orderNo: string; grandTotal: string; status: string };
      payment: Record<string, unknown> | null;
      replayed: boolean;
    }>('POST', '/internal/orders/direct', input);
  }

  /**
   * Stop a still-unpaid order (an auto-repeat plan was stopped). PAID = the payment won the race, the
   * order is left alone; CLOSED / ABSENT = nothing to do. Safe to repeat.
   */
  async cancelUnpaid(
    orderId: string,
    userId: string,
    reasonCode: string,
  ): Promise<'CANCELLED' | 'CLOSED' | 'PAID' | 'ABSENT'> {
    const r = await this.call<{ result: 'CANCELLED' | 'CLOSED' | 'PAID' | 'ABSENT' }>(
      'POST',
      `/internal/orders/${encodeURIComponent(orderId)}/cancel-unpaid`,
      { userId, reasonCode },
    );
    return r.result;
  }

  /** Refund one prescription line (idempotent per sourceRef). 409 NOT_CANCELLABLE once it shipped. */
  async cancelRxLine(
    orderId: string,
    input: { lines: { variantId: string; qty: number }[]; sourceRef: string; reasonCode: string },
  ): Promise<void> {
    await this.call(
      'POST',
      `/internal/orders/${encodeURIComponent(orderId)}/rx-line-cancel`,
      input,
    );
  }

  /** Order statuses by id (reservation sweep): absent ids are missing from the answer. */
  async statuses(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.call<{ id: string; status: string }[]>(
      'GET',
      `/internal/orders/status?ids=${ids.map(encodeURIComponent).join(',')}`,
    );
    return new Map(rows.map((r) => [r.id, r.status]));
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: object): Promise<T> {
    const { config, logger } = this.deps;
    const token = config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined)
      throw new ServiceUnavailableError('order-service is not configured (INTERNAL_SERVICE_TOKEN)');
    for (let attempt = 1; ; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(`${config.ORDER_SERVICE_URL}${path}`, {
          method,
          headers: {
            [INTERNAL_TOKEN_HEADER]: token,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(8_000),
        });
      } catch (err) {
        if (attempt < 2) continue;
        logger.warn({ err, path }, 'order-service call failed');
        throw new ServiceUnavailableError('order-service is unavailable; try again', {
          cause: err,
        });
      }
      const json = (await res.json().catch(() => ({}))) as {
        data?: T;
        error?: { code?: string; message?: string; details?: unknown };
      };
      if (res.ok) return json.data as T;
      if (res.status >= 500 && attempt < 2) continue;
      if (res.status >= 400 && res.status < 500)
        throw new AppError(
          res.status === 422 ? ErrorCode.VALIDATION_ERROR : ErrorCode.CONFLICT,
          json.error?.message ?? 'order-service refused the request',
          res.status === 422 ? 422 : 409,
          { details: json.error?.details },
        );
      throw new ServiceUnavailableError('order-service is unavailable; try again');
    }
  }

  async view(orderId: string): Promise<OrderView | null> {
    const { config, logger } = this.deps;
    const token = config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined)
      throw new ServiceUnavailableError('order-service is not configured (INTERNAL_SERVICE_TOKEN)');
    const url = `${config.ORDER_SERVICE_URL}/internal/orders/${encodeURIComponent(orderId)}`;
    for (let attempt = 1; ; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(url, {
          headers: { [INTERNAL_TOKEN_HEADER]: token },
          signal: AbortSignal.timeout(3_000),
        });
      } catch (err) {
        if (attempt < 2) continue;
        logger.warn({ err, orderId }, 'order-service call failed');
        throw new ServiceUnavailableError('order-service is unavailable; try again', {
          cause: err,
        });
      }
      if (res.status === 404 || res.status === 400 || res.status === 422) return null;
      const body = (await res.json().catch(() => ({}))) as { data?: OrderView };
      if (res.ok) return body.data ?? null;
      if (res.status >= 500 && attempt < 2) continue;
      logger.warn({ status: res.status, orderId }, 'order-service refused the order lookup');
      throw new ServiceUnavailableError('order-service is unavailable; try again');
    }
  }
}
