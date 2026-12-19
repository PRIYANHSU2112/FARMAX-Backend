/**
 * D-80 backfill 3b: rebuilds delivery lanes (warehouse → PIN road km + days) and sends every
 * changed lane set to order-service as chunked `logistics.delivery_lanes_changed.v1` events.
 *
 *   pnpm --filter @farmx/logistics-service lanes:rebuild -- --all
 *   pnpm --filter @farmx/logistics-service lanes:rebuild -- <warehouseId>
 *   pnpm --filter @farmx/logistics-service lanes:rebuild -- --resend
 *
 * Run after `pincode-geo:import`. Safe to repeat: a warehouse whose lanes did not change cuts no
 * new lane version. `--resend` sends the live rates and EVERY lane set again: run it once after a
 * deploy that adds a service listening to them (inventory + warehouse in D-80 P5). Prints lanes, estimated (district average) and unmeasured PINs per warehouse.
 */
import { randomUUID } from 'node:crypto';

import { createLogger } from '@farmx/common/logger';

import { loadConfig } from '../src/config/index.js';
import { createAppContainer } from '../src/container.js';
import { features } from '../src/routes/index.js';

const arg = process.argv.slice(2).find((a) => a !== '--');
if (arg === undefined) throw new Error('usage: lanes:rebuild -- --all | --resend | <warehouseId>');
const started = Date.now();
const config = loadConfig();
const logger = createLogger({ service: 'lanes-rebuild', level: 'info' });
const container = createAppContainer({ config, logger });
for (const m of features) m.register?.(container);
try {
  const { deliveryRatesService } = container.cradle;
  const correlationId = `lanes-rebuild-${randomUUID()}`;
  const resend = arg === '--resend';
  if (resend)
    logger.info({ version: await deliveryRatesService.resendRates(correlationId) }, 'rates resent');
  const results =
    resend || arg === '--all'
      ? await deliveryRatesService.rebuildAllLanes(correlationId, resend)
      : [await deliveryRatesService.rebuildLanes(arg, correlationId)];
  logger.info({ results, ms: Date.now() - started }, 'lanes rebuilt');
} finally {
  await container.dispose();
}
