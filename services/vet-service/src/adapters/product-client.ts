import { ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { VetConfig } from '../config/index.js';

/** product-service `GET /internal/products/clinical` (one variant). */
export interface ClinicalFacts {
  variantId: string;
  productId: string;
  productName: string;
  variantName: string;
  genericName: string | null;
  manufacturerName: string | null;
  /** Decimal string, e.g. "1.000". */
  packSize: string;
  /** Pack unit code (KG, G, L, ML, DOSE, …). */
  packUnit: string;
  dosageForm: string | null;
  routes: string[];
  species: string[];
  ingredients: {
    name: string;
    strength: string;
    unit: string;
    perQuantity: string | null;
    perUnit: string | null;
  }[];
  /** null = not stated on the label (never treated as 0). */
  withdrawalMeatDays: number | null;
  withdrawalEggDays: number | null;
  isAntimicrobial: boolean;
  isPrescriptionRequired: boolean;
  imageUrl: string | null;
  isActive: boolean;
}

/**
 * product-service internal reads (shared token, never through the gateway). Called only BEFORE a
 * transaction. 503 on any failure: a prescription is never written from guessed product data.
 */
export class ProductClient {
  constructor(private readonly deps: { config: Readonly<VetConfig>; logger: Logger }) {}

  /** Same actives + form: the product's other packs (sameProduct) and other makers. */
  async equivalents(variantId: string): Promise<(ClinicalFacts & { sameProduct: boolean })[]> {
    const { config, logger } = this.deps;
    const token = config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined)
      throw new ServiceUnavailableError(
        'product-service is not configured (INTERNAL_SERVICE_TOKEN)',
      );
    try {
      const res = await fetch(
        `${config.PRODUCT_SERVICE_URL}/internal/products/clinical/${encodeURIComponent(variantId)}/equivalents`,
        { headers: { [INTERNAL_TOKEN_HEADER]: token }, signal: AbortSignal.timeout(3_000) },
      );
      const body = (await res.json().catch(() => ({}))) as {
        data?: (ClinicalFacts & { sameProduct: boolean })[];
      };
      if (res.ok) return body.data ?? [];
      throw new Error(`status ${String(res.status)}`);
    } catch (err) {
      logger.warn({ err }, 'product-service equivalents failed');
      throw new ServiceUnavailableError('product-service is unavailable; try again', {
        cause: err,
      });
    }
  }

  async clinical(variantIds: readonly string[]): Promise<Map<string, ClinicalFacts>> {
    const ids = [...new Set(variantIds)];
    if (ids.length === 0) return new Map();
    const { config, logger } = this.deps;
    const token = config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined)
      throw new ServiceUnavailableError(
        'product-service is not configured (INTERNAL_SERVICE_TOKEN)',
      );
    const qs = ids.map((id) => `ids=${encodeURIComponent(id)}`).join('&');
    for (let attempt = 1; ; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(`${config.PRODUCT_SERVICE_URL}/internal/products/clinical?${qs}`, {
          headers: { [INTERNAL_TOKEN_HEADER]: token },
          signal: AbortSignal.timeout(3_000),
        });
      } catch (err) {
        if (attempt < 2) continue;
        logger.warn({ err }, 'product-service call failed');
        throw new ServiceUnavailableError('product-service is unavailable; try again', {
          cause: err,
        });
      }
      const body = (await res.json().catch(() => ({}))) as { data?: ClinicalFacts[] };
      if (res.ok) return new Map((body.data ?? []).map((f) => [f.variantId, f]));
      if (res.status >= 500 && attempt < 2) continue;
      logger.warn({ status: res.status }, 'product-service refused the clinical lookup');
      throw new ServiceUnavailableError('product-service is unavailable; try again');
    }
  }
  /** D-81 vet app medicines: one page of the clinical catalogue (published, active, with actives). */
  async clinicalCatalog(
    cursor: string | null,
  ): Promise<{ items: ClinicalFacts[]; nextCursor: string | null }> {
    const { config, logger } = this.deps;
    const token = config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined)
      throw new ServiceUnavailableError(
        'product-service is not configured (INTERNAL_SERVICE_TOKEN)',
      );
    const qs = cursor === null ? 'limit=200' : `limit=200&cursor=${encodeURIComponent(cursor)}`;
    for (let attempt = 1; ; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(
          `${config.PRODUCT_SERVICE_URL}/internal/products/clinical/catalog?${qs}`,
          {
            headers: { [INTERNAL_TOKEN_HEADER]: token },
            signal: AbortSignal.timeout(5_000),
          },
        );
      } catch (err) {
        if (attempt < 2) continue;
        logger.warn({ err }, 'product-service catalogue call failed');
        throw new ServiceUnavailableError('product-service is unavailable; try again', {
          cause: err,
        });
      }
      const body = (await res.json().catch(() => ({}))) as {
        data?: { items?: ClinicalFacts[]; nextCursor?: string | null };
      };
      if (res.ok)
        return { items: body.data?.items ?? [], nextCursor: body.data?.nextCursor ?? null };
      if (res.status >= 500 && attempt < 2) continue;
      logger.warn({ status: res.status }, 'product-service refused the catalogue read');
      throw new ServiceUnavailableError('product-service is unavailable; try again');
    }
  }
}
