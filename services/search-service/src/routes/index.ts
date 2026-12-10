import type { DocsOptions, ServiceModule } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import type { SearchConfig } from '../config/index.js';
import { ASSISTANT_TAG, assistantModule } from '../features/assistant/index.js';
import { ADMIN_TAG, indexingModule } from '../features/indexing/index.js';
import {
  ADMIN_ANALYTICS_TAG,
  SEARCH_TAG,
  searchAdminModule,
  searchModule,
} from '../features/search/index.js';

/**
 * search-service (D-66, delivery 1: unified search). The gateway maps
 *   /v1/search/*        → /search/*         anonymous, customers, staff (ACL from the token)
 *   /v1/admin/search/*  → /admin/search/*   admin panel (GLOBAL `search.admin`)
 *   /v1/assistant/*     → /assistant/*      customer app farmer assistant (D-70, customers only)
 * `/metrics` and `/internal/*` are never routed by the gateway.
 */
export const features: readonly ServiceModule[] = [
  indexingModule,
  searchModule,
  searchAdminModule,
  assistantModule,
];

/** Scrape collectors of `/metrics` (the route itself comes from @farmx/common, fed by `metrics`). */
export const opsRoutes: FastifyPluginAsync = async (app) => {
  const metrics = app.diContainer.resolve('metrics');
  metrics.onScrape(async () => {
    const counts = await app.diContainer.resolve('indexingRepository').counts();
    metrics.queueDepth.reset();
    for (const c of counts) metrics.queueDepth.set({ type: c.type, status: c.status }, c.n);
  });
  metrics.onScrape(async () => {
    const ratio = await app.diContainer.resolve('indexStore').diskUsedRatio();
    if (ratio !== null) metrics.diskUsedRatio.set(ratio);
  });
};

/** Spec only (`/api-docs.json`); the gateway merges it into the single FarmX Swagger UI. */
export const createDocsOptions = (config: SearchConfig): DocsOptions => ({
  title: 'FarmX Search Service API',
  version: config.SERVICE_VERSION,
  description:
    'Unified search (D-66): exact, keyword, semantic and hybrid search over products, medicines, diseases, warehouses, inventory, orders and prescriptions (OpenSearch, kept in sync from the owner services over RabbitMQ). What a caller finds depends only on their token. Admin: index health, blue/green reindex, failed tasks, analytics.',
  tags: [
    { name: 'Health', description: 'Public liveness and readiness probes.' },
    {
      name: SEARCH_TAG,
      description:
        'Customer app, admin panel and anonymous visitors: search, suggestions, own history.',
    },
    {
      name: ADMIN_TAG,
      description: 'Admin panel (GLOBAL `search.admin`): indexes, reindex, tasks.',
    },
    {
      name: ADMIN_ANALYTICS_TAG,
      description: 'Admin panel (GLOBAL `search.admin`): search analytics.',
    },
    {
      name: ASSISTANT_TAG,
      description:
        'Customer app (D-70): the farmer assistant. Product search, cart adds and own orders run as the signed-in customer; replies carry UI blocks (product cards, CHECKOUT / VET_CALL / SUPPORT buttons).',
    },
  ],
});
