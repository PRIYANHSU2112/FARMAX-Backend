import { createLogger } from '@farmx/common/logger';
import { createDatabaseClient } from '@farmx/database/client';
import { afterAll, describe, expect, it } from 'vitest';

import { ProductsRepository } from '../../src/features/products/products.repository.js';
import { ReviewsRepository } from '../../src/features/reviews/reviews.repository.js';

const URL = process.env.PRODUCT_IT_DATABASE_URL;

/** D-76 #74: each queue's SQL runs on real Postgres (the numbers are covered by the routes test). */
describe.skipIf(URL === undefined)('approval SLA reads (Postgres)', () => {
  const db = createDatabaseClient({
    url: URL ?? '',
    logger: createLogger({ service: 'product-it', level: 'silent' }),
  });
  afterAll(() => db.$disconnect());

  it('products, held reviews and review reports', async () => {
    const products = new ProductsRepository({ db } as never);
    const reviews = new ReviewsRepository({ db } as never);
    const gte = new Date(Date.now() - 92 * 86_400_000);
    const lt = new Date();
    for (const rows of [
      await products.reviewSlaRows(gte, lt),
      await reviews.moderationSlaRows(gte, lt),
      await reviews.reportSlaRows(gte, lt),
    ]) {
      expect(Array.isArray(rows)).toBe(true);
      for (const r of rows) expect(r.enteredAt).toBeInstanceOf(Date);
    }
  });
});
