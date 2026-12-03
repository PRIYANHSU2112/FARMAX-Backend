import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';
import type { VariantFactsV1 } from '@farmx/infra/events';
import type { SearchDocsPage } from '@farmx/infra/search';

import type { SearchConfig } from '../config/index.js';

/** Entity types with an owner `search-docs` route. */
export type OwnerType = 'PRODUCT' | 'DISEASE' | 'WAREHOUSE' | 'STOCK' | 'ORDER' | 'PRESCRIPTION';

const ROUTES: Record<OwnerType, (c: Readonly<SearchConfig>) => string> = {
  PRODUCT: (c) => `${c.PRODUCT_SERVICE_URL}/internal/products/search-docs?kind=product`,
  DISEASE: (c) => `${c.PRODUCT_SERVICE_URL}/internal/products/search-docs?kind=disease`,
  // warehouse-service: the warehouse master and stock are separate features.
  WAREHOUSE: (c) => `${c.WAREHOUSE_SERVICE_URL}/internal/wms/warehouses/search-docs?kind=warehouse`,
  STOCK: (c) => `${c.WAREHOUSE_SERVICE_URL}/internal/wms/stock/search-docs?kind=stock`,
  ORDER: (c) => `${c.ORDER_SERVICE_URL}/internal/orders/search-docs?kind=order`,
  PRESCRIPTION: (c) => `${c.VET_SERVICE_URL}/internal/vet/search-docs?kind=prescription`,
};

/**
 * Reads the canonical documents from their owner services (D-66 hydration). Every failure throws:
 * the worker marks the tasks failed and retries them with backoff. 10 s per call (< 2 min lease).
 */
export class OwnerClient {
  constructor(private readonly deps: { config: Readonly<SearchConfig> }) {}

  private async get<T>(url: string, signal?: AbortSignal): Promise<T> {
    const token = this.deps.config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined) throw new Error('INTERNAL_SERVICE_TOKEN is not set');
    const timeout = AbortSignal.timeout(10_000);
    const res = await fetch(url, {
      headers: { [INTERNAL_TOKEN_HEADER]: token },
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`owner ${new URL(url).pathname} → ${res.status}`);
    }
    return ((await res.json()) as { data: T }).data;
  }

  /** The current documents of ≤ 100 entities (missing / gone ones come back in `deleted`). */
  byIds<T>(type: OwnerType, ids: readonly string[], signal?: AbortSignal) {
    const qs = ids.map((id) => `&ids=${encodeURIComponent(id)}`).join('');
    return this.get<SearchDocsPage<T>>(`${ROUTES[type](this.deps.config)}${qs}`, signal);
  }

  /** One reindex page (≤ 200 docs) after the `after` cursor. */
  page<T>(type: OwnerType, after: string | null, limit: number, signal?: AbortSignal) {
    const cursor = after === null ? '' : `&after=${encodeURIComponent(after)}`;
    return this.get<SearchDocsPage<T>>(
      `${ROUTES[type](this.deps.config)}&limit=${limit}${cursor}`,
      signal,
    );
  }

  /** Names / SKU / barcode of ≤ 100 variants (existing product-service route) for stock docs. */
  async variantFacts(ids: readonly string[], signal?: AbortSignal): Promise<VariantFactsV1[]> {
    if (ids.length === 0) return [];
    const qs = ids.map((id) => `ids=${encodeURIComponent(id)}`).join('&');
    return this.get<VariantFactsV1[]>(
      `${this.deps.config.PRODUCT_SERVICE_URL}/internal/products/variants?${qs}`,
      signal,
    );
  }
}
