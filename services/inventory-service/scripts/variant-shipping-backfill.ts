/**
 * D-80 backfill 1: fills weight + pack dims (length / width / height mm) of every projected variant
 * from product-service `GET /internal/products/variants?ids=` (100 ids a call, keyset by id). The
 * live `product.variant_upserted.v1` consumer only carries them for variants changed after D-80.
 *
 *   pnpm --filter @farmx/inventory-service backfill:variant-shipping
 *
 * Safe beside the live consumer and to repeat (a row with newer facts is skipped). Prints a gap
 * report: variants with no weight or no dims (fix them in the catalogue; the fee engine uses
 * category defaults until then). Env: as the service + PRODUCT_SERVICE_URL.
 */
import { createLogger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';
import type { VariantFactsV1 } from '@farmx/infra/events';

import { loadConfig } from '../src/config/index.js';
import { createAppContainer } from '../src/container.js';
import { features } from '../src/routes/index.js';

const PAGE = 100;
const config = loadConfig();
const logger = createLogger({ service: 'variant-shipping-backfill', level: 'info' });
const token = config.INTERNAL_SERVICE_TOKEN;
if (token === undefined) throw new Error('INTERNAL_SERVICE_TOKEN is not set');
const productUrl = process.env.PRODUCT_SERVICE_URL ?? 'http://localhost:3005';
const container = createAppContainer({ config, logger });
for (const m of features) m.register?.(container);
const repo = container.cradle.projectionsRepository;
const started = Date.now();
const report = {
  variants: 0,
  updated: 0,
  notInCatalogue: 0,
  noWeight: [] as string[],
  noDims: [] as string[],
};
try {
  for (let after: string | null = null; ;) {
    const ids = await repo.variantIdsAfter(after, PAGE);
    if (ids.length === 0) break;
    const res = await fetch(
      `${productUrl}/internal/products/variants?${ids.map((id) => `ids=${id}`).join('&')}`,
      { headers: { [INTERNAL_TOKEN_HEADER]: token }, signal: AbortSignal.timeout(15_000) },
    );
    if (!res.ok) throw new Error(`product-service answered ${res.status}`);
    const facts = ((await res.json()) as { data: VariantFactsV1[] }).data;
    report.updated += await repo.setShipping(
      facts.map((f) => ({
        variantId: f.variantId,
        weightGrams: f.weightGrams ?? null,
        lengthMm: f.lengthMm ?? null,
        widthMm: f.widthMm ?? null,
        heightMm: f.heightMm ?? null,
        version: f.version,
      })),
    );
    for (const f of facts) {
      if (f.weightGrams == null) report.noWeight.push(f.sku);
      if (f.lengthMm == null || f.widthMm == null || f.heightMm == null) report.noDims.push(f.sku);
    }
    report.variants += ids.length;
    report.notInCatalogue += ids.length - facts.length;
    after = ids[ids.length - 1] ?? null;
  }
  logger.info(
    {
      ...report,
      noWeightCount: report.noWeight.length,
      noDimsCount: report.noDims.length,
      ms: Date.now() - started,
    },
    'variant shipping facts backfilled (noWeight / noDims list SKUs to fix in the catalogue)',
  );
} finally {
  await container.dispose();
}
