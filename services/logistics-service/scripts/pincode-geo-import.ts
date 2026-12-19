/**
 * D-80 backfill 3a: imports All-India PIN centroids into `logistics_pincode_geo` from the India Post
 * "All India Pincode Directory" CSV (data.gov.in; one row per post office), averaged per PIN.
 *
 *   pnpm --filter @farmx/logistics-service pincode-geo:import -- <path/to/pincodes.csv>
 *
 * Safe to repeat: rows an admin corrected (source ADMIN) are never overwritten. Prints a gap report
 * (PINs without coordinates, warehouses without a location); lanes are rebuilt after it (phase 3).
 */
import { readFileSync } from 'node:fs';

import { createLogger } from '@farmx/common/logger';

import { loadConfig } from '../src/config/index.js';
import { createAppContainer } from '../src/container.js';
import { pincodeCentroids } from '../src/features/deliveryrates/index.js';
import { features } from '../src/routes/index.js';

const file = process.argv.slice(2).find((a) => a !== '--');
if (file === undefined) throw new Error('usage: pincode-geo:import -- <pincodes.csv>');
const started = Date.now();
const { rows, skipped } = pincodeCentroids(readFileSync(file, 'utf8').split(/\r?\n/));
const config = loadConfig();
const logger = createLogger({ service: 'pincode-geo-import', level: 'info' });
const container = createAppContainer({ config, logger });
for (const m of features) m.register?.(container);
try {
  const { deliveryRatesService } = container.cradle;
  const result = await deliveryRatesService.importGeo(rows);
  const noLocation = await deliveryRatesService.warehousesWithoutLocation();
  logger.info(
    {
      ...result,
      skippedLines: skipped,
      warehousesWithoutLocation: noLocation,
      ms: Date.now() - started,
    },
    'PIN centroids imported',
  );
} finally {
  await container.dispose();
}
