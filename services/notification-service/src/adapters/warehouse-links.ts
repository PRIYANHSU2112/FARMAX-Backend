import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { NotificationConfig } from '../config/index.js';

/** A slow warehouse must not hold the SMS worker: no link rather than a late SMS. */
const TIMEOUT_MS = 300;

/**
 * D-75 W11.13: the customer tracking link of a shipment, asked at SMS send time only. The URL is
 * a bearer secret: it is used in memory for the provider call and never stored or logged here.
 */
export class WarehouseLinks {
  constructor(private readonly deps: { config: NotificationConfig; logger: Logger }) {}

  /** null = no live link, or warehouse-service unavailable (the SMS goes without the link). */
  async trackingUrl(shipmentId: string): Promise<string | null> {
    const { config, logger } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined) return null;
    try {
      const res = await fetch(
        `${config.WAREHOUSE_SERVICE_URL}/internal/wms/shipments/${encodeURIComponent(shipmentId)}/tracking-link`,
        {
          headers: { [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      if (!res.ok) return null;
      const body = (await res.json()) as { data?: { url?: unknown } };
      return typeof body.data?.url === 'string' ? body.data.url : null;
    } catch (err) {
      logger.warn(
        { err: (err as Error).name },
        'tracking link lookup failed; SMS without the link',
      );
      return null;
    }
  }
}
