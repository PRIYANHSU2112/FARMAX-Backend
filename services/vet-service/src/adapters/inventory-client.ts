import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { VetConfig } from '../config/index.js';

/**
 * inventory-service availability for the farm's pin code (pack rounding / substitution at
 * add-to-cart). Unavailable → null (the caller treats stock as unknown and keeps the vet's pack).
 */
export class InventoryClient {
  constructor(private readonly deps: { config: Readonly<VetConfig>; logger: Logger }) {}

  /** Variant ids that CANNOT be fulfilled at these quantities (shortfall), or null when unknown. */
  async shortfall(
    pinCode: string,
    lines: { variantId: string; qty: number }[],
  ): Promise<Set<string> | null> {
    const { config, logger } = this.deps;
    const token = config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined || lines.length === 0) return lines.length === 0 ? new Set() : null;
    try {
      const res = await fetch(`${config.INVENTORY_SERVICE_URL}/internal/inventory/availability`, {
        method: 'POST',
        headers: { [INTERNAL_TOKEN_HEADER]: token, 'content-type': 'application/json' },
        body: JSON.stringify({ pinCode, lines }),
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { data?: { shortfall?: { variantId: string }[] } };
      return new Set((body.data?.shortfall ?? []).map((s) => s.variantId));
    } catch (err) {
      logger.warn({ err }, 'inventory availability failed; stock unknown');
      return null;
    }
  }
}
