import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { WarehouseConfig } from '../config/index.js';

/** FarmX-borne SOR / JIT loss of one node (vendor-service LOSS payables, integer paise). */
export interface NodeLoss {
  warehouseId: string | null;
  amountPaise: number;
  qty: number;
}

/** D-77 vendor-service reads. `null` = vendor-service unavailable (the caller shows NOT_AVAILABLE). */
export class VendorClient {
  constructor(private readonly deps: { config: WarehouseConfig; logger: Logger }) {}

  async lossTotals(from: Date, to: Date): Promise<NodeLoss[] | null> {
    const { config, logger } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined) return null;
    try {
      const qs = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() });
      const res = await fetch(`${config.VENDOR_SERVICE_URL}/internal/settlements/loss-totals?${qs.toString()}`, {
        headers: { [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN },
        signal: AbortSignal.timeout(2_000),
      });
      if (!res.ok) {
        logger.warn({ status: res.status }, 'vendor loss totals call failed');
        return null;
      }
      return ((await res.json()) as { data: NodeLoss[] }).data;
    } catch (err) {
      logger.warn({ err }, 'vendor-service unavailable');
      return null;
    }
  }
}
