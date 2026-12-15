import type { Logger } from '@farmx/common/logger';

import type { VendorConfig } from '../config/index.js';
import { type InternalTarget, callInternal, callInternalEnvelope } from './internal-http.js';

type Service = 'warehouse' | 'ads' | 'auth' | 'catalog' | 'farm' | 'product' | 'order' | 'call';

/**
 * D-79: the other services vendor-service calls (sagas, master data, backfill). `/internal/*` with
 * the service token; network / 5xx retried once inside callInternal; 4xx → UpstreamRefusal.
 */
export class Upstreams {
  private readonly targets: Record<Service, InternalTarget>;

  constructor(deps: { config: VendorConfig; logger: Logger }) {
    const { config, logger } = deps;
    const t = (service: string, baseUrl: string): InternalTarget => ({ service, baseUrl, token: config.INTERNAL_SERVICE_TOKEN, logger, timeoutMs: 5_000 });
    this.targets = {
      warehouse: t('warehouse-service', config.WAREHOUSE_SERVICE_URL),
      ads: t('ads-service', config.ADS_SERVICE_URL),
      auth: t('auth-service', config.AUTH_SERVICE_URL),
      catalog: t('catalog-service', config.CATALOG_SERVICE_URL),
      farm: t('farm-service', config.FARM_SERVICE_URL),
      product: t('product-service', config.PRODUCT_SERVICE_URL),
      order: t('order-service', config.ORDER_SERVICE_URL),
      call: t('call-service', config.CALL_SERVICE_URL),
    };
  }

  call<T>(service: Service, method: 'GET' | 'POST' | 'PUT', path: string, body?: object): Promise<T> {
    return callInternal<T>(this.targets[service], method, path, body);
  }

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller names the row type of the answer
  page<T>(service: Service, path: string): Promise<{ items: T[]; nextCursor: string | null }> {
    return callInternalEnvelope(this.targets[service], 'GET', path).then((r) => ({
      items: r.data as T[],
      nextCursor: (r.meta.nextCursor as string | null | undefined) ?? null,
    }));
  }
}
