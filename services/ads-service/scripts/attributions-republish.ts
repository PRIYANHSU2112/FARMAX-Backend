/**
 * D-76 #2 one-time backfill: publish ads.attribution_changed.v1 for every attributed order, so
 * order-service can split GMV by AD_CLICK / SALES_CALL for orders attributed before the event existed.
 *
 *   pnpm --filter @farmx/ads-service republish:attributions
 *
 * Safe to re-run and to run beside live traffic: each snapshot is taken under the order lock and
 * order-service keeps the newest one. Env: DATABASE_URL (the outbox relay sends the events).
 */
import { createLogger } from '@farmx/common/logger';

import { loadConfig } from '../src/config/index.js';
import { createAppContainer } from '../src/container.js';

const config = loadConfig();
const logger = createLogger({ service: 'ads-attributions-republish', level: 'info' });
const container = createAppContainer({ config, logger });
try {
  const orders = await container.cradle.trackingService.republishAttributions();
  logger.info({ orders }, 'ads attributions republished');
} finally {
  await container.dispose();
}
