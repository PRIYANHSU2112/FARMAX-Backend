import type { Logger } from '@farmx/common/logger';

import type { AccountingConfig } from '../config/index.js';
import { type InternalTarget, callInternal } from './internal-http.js';

export type Upstream = 'order' | 'payment' | 'vendor' | 'warehouse' | 'product';

export interface FeedPageOf<T> {
  items: T[];
  nextCursor: string | null;
}

export interface WarehouseFacts {
  id: string;
  code: string;
  name: string;
  gstin: string | null;
  stateCode: string;
}

const WAREHOUSES_TTL_MS = 10 * 60_000;

/** Internal routes of the services that own the money records (service token, 1 retry). */
export class Upstreams {
  private readonly targets: Record<Upstream, InternalTarget>;
  private warehouses: { at: number; rows: Map<string, WarehouseFacts> } | undefined;

  constructor({ config, logger }: { config: AccountingConfig; logger: Logger }) {
    const target = (service: string, baseUrl: string): InternalTarget => ({
      service,
      baseUrl,
      token: config.INTERNAL_SERVICE_TOKEN,
      logger,
      timeoutMs: 10_000,
    });
    this.targets = {
      order: target('order-service', config.ORDER_SERVICE_URL),
      payment: target('payment-service', config.PAYMENT_SERVICE_URL),
      vendor: target('vendor-service', config.VENDOR_SERVICE_URL),
      warehouse: target('warehouse-service', config.WAREHOUSE_SERVICE_URL),
      product: target('product-service', config.PRODUCT_SERVICE_URL),
    };
  }

  get<T>(service: Upstream, path: string): Promise<T> {
    return callInternal<T>(this.targets[service], 'GET', path);
  }

  post<T>(service: Upstream, path: string, body: object): Promise<T> {
    return callInternal<T>(this.targets[service], 'POST', path, body);
  }

  feed<T>(
    service: Upstream,
    path: string,
    after: string | null,
    limit: number,
  ): Promise<FeedPageOf<T>> {
    const qs = new URLSearchParams({
      limit: String(limit),
      ...(after === null ? {} : { after }),
    });
    return this.get(service, `${path}?${qs.toString()}`);
  }

  /** Every warehouse with its GSTIN (kept 10 minutes). */
  async warehouseFacts(): Promise<Map<string, WarehouseFacts>> {
    if (this.warehouses === undefined || Date.now() - this.warehouses.at > WAREHOUSES_TTL_MS) {
      try {
        const rows = await this.get<WarehouseFacts[]>(
          'warehouse',
          '/internal/wms/accounting/warehouses',
        );
        this.warehouses = { at: Date.now(), rows: new Map(rows.map((w) => [w.id, w])) };
      } catch (err) {
        // Warehouses hardly change: the last list is good while warehouse-service is down.
        if (this.warehouses === undefined) throw err;
      }
    }
    return this.warehouses.rows;
  }
}
