/**
 * D-76 #10 one-time backfill of `search_user_orders` (customers' orders of the last 92 days) from
 * order-service `GET /internal/orders/search-docs` (the reindex paging, ids ascending).
 *
 *   pnpm --filter @farmx/search-service backfill:user-orders
 *
 * Safe to re-run and to run beside the live consumer: the upsert never turns a paid order back to
 * unpaid. Paging starts at the uuid v7 of 92 days ago (order ids are uuid v7, time-ordered).
 * Env: DATABASE_URL, ORDER_SERVICE_URL, INTERNAL_SERVICE_TOKEN (as the service).
 */
import { createLogger } from '@farmx/common/logger';
import type { OrderSearchDocV1, SearchDocsPage } from '@farmx/infra/search';

import { loadConfig } from '../src/config/index.js';
import { createAppContainer } from '../src/container.js';

const DAYS = 92;
const PAID = new Set(['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED']);

/** The smallest uuid v7 of a millisecond: ids at or after it were made at or after `ms`. */
const uuidV7Floor = (ms: number): string => {
  const hex = ms.toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-000000000000`;
};

const config = loadConfig();
const logger = createLogger({ service: 'search-user-orders-backfill', level: 'info' });
const container = createAppContainer({ config, logger });
const { ownerClient, searchRepository } = container.cradle;
const since = Date.now() - DAYS * 86_400_000;
let after: string | null = uuidV7Floor(since);
let pages = 0;
let rows = 0;
try {
  for (;;) {
    const page: SearchDocsPage<OrderSearchDocV1> = await ownerClient.page('ORDER', after, 200);
    const docs = page.docs.filter((d) => Date.parse(d.placedAt) >= since);
    rows += await searchRepository.upsertUserOrders(
      docs.map((d) => ({
        orderId: d.id,
        userId: d.customerUserId,
        placedAt: new Date(d.placedAt),
        paid: PAID.has(d.paymentStatus),
      })),
    );
    pages += 1;
    const last = page.docs.at(-1);
    if (last === undefined || page.docs.length < 200) break;
    after = last.id;
  }
  logger.info({ pages, rows }, 'search_user_orders backfilled');
} finally {
  await container.dispose();
}
