/**
 * D-80 backfill 2: re-emits `warehouse.upserted.v1` for every live warehouse and the complete
 * `warehouse.coverage_replaced.v1` of each, at their CURRENT versions, through the outbox. The
 * new consumers (order-service `order_warehouses`, logistics-service warehouse + coverage copies)
 * fill themselves; consumers that already hold a version skip it, so it is safe to repeat.
 *
 *   pnpm --filter @farmx/warehouse-service backfill:warehouses
 *
 * Run once after the D-80 P1 migration, with warehouse-service running (its relay publishes the
 * outbox rows). Env: as the service.
 */
import { createLogger } from '@farmx/common/logger';

import { loadConfig } from '../src/config/index.js';
import { createAppContainer } from '../src/container.js';
import { features } from '../src/routes/index.js';

const config = loadConfig();
const logger = createLogger({ service: 'warehouses-republish', level: 'info' });
const container = createAppContainer({ config, logger });
for (const m of features) m.register?.(container);
const started = Date.now();
const correlationId = `d80-backfill-${started}`;
try {
  const { warehousesService, serviceAreasService } = container.cradle;
  const all = await warehousesService.republishAll(correlationId);
  const coverage = await serviceAreasService.republishCoverage(all, correlationId);
  logger.info(
    { warehouses: all.length, coverage, ms: Date.now() - started, correlationId },
    'warehouse events re-emitted; check the order_warehouses / logistics_warehouses counts',
  );
} finally {
  await container.dispose();
}
