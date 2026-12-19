import { ServiceUnavailableError } from '@farmx/common/errors';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { LogisticsConfig } from '../config/index.js';

/** order-service `POST /internal/orders/delivery-fees` row (D-80 P8; before GST, no PII). */
export interface OrderFee {
  orderId: string;
  tierCode: string | null;
  fullFeePaise: number;
  collectedPaise: number;
}

/** order-service internal reads (service token); only the nightly costing job calls it. */
export class OrderClient {
  constructor(private readonly deps: { config: LogisticsConfig }) {}

  /** At most 100 orders per call; unknown ids are left out. */
  async deliveryFees(ids: readonly string[]): Promise<OrderFee[]> {
    const { config } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined)
      throw new ServiceUnavailableError('order-service is not configured');
    const res = await fetch(`${config.ORDER_SERVICE_URL}/internal/orders/delivery-fees`, {
      method: 'POST',
      headers: {
        [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ids }),
      signal: AbortSignal.timeout(10_000),
    }).catch((err: unknown) => {
      throw new ServiceUnavailableError('Orders are not reachable', { cause: err });
    });
    if (!res.ok)
      throw new ServiceUnavailableError(`Orders answered ${String(res.status)}; try again shortly`);
    return ((await res.json()) as { data: OrderFee[] }).data;
  }
}
