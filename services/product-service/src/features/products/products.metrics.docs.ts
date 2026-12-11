import { metricValueSchema } from '@farmx/common/metrics';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_ADMIN, IDEMPOTENCY_KEY, IF_MATCH, VERSION_ETAG } from '../../docs/shared.js';

export const ADMIN_CATALOG_METRICS_TAG = 'Admin · Catalog Metrics';

const targets = Joi.object({
  skuTarget: Joi.number().integer().allow(null).example(1200),
  brandTarget: Joi.number().integer().allow(null).example(80),
  version: Joi.number().integer().example(3),
  updatedAt: Joi.string().isoDate(),
}).meta({ className: 'CatalogTargets' });

const versionConflict = {
  summary: 'VERSION_CONFLICT (stale If-Match)',
  message: 'The targets were changed by someone else; reload and retry',
  details: { reason: 'VERSION_CONFLICT', currentVersion: 3 },
};

export const PRODUCT_METRICS_DOCS: Record<'catalogue' | 'targets' | 'setTargets', RouteDocs> = {
  catalogue: {
    tag: ADMIN_CATALOG_METRICS_TAG,
    summary: 'Active SKUs and brands vs target (#16), verification time (#22)',
    description:
      'Between two India days (both inclusive, at most 92 apart). Active SKU = a live, active variant of a live, active PUBLISHED product; brands = their distinct brands. `previous` of `activeSkus` / `activeBrands` = how many of today’s were already listed before `from` (listed = product approved and variant created), so the change is the growth; `target` = the onboarding target. `skuTargetPct` / `brandTargetPct` = count ÷ target (null without a target). `verificationP50` / `P90` = hours from the last submission to approval for products approved in the range (`approvedAt` is set only by approve; reinstate never moves it), against the period before. Cached 60 s, or 1 h for a range wholly in the past; a new target shows at once.',
    auth: AUTH_ADMIN,
    permission: 'catalogue.view',
    success: {
      status: 200,
      description: 'Metrics',
      data: Joi.object({
        from: Joi.string().example('2026-11-11'),
        to: Joi.string().example('2026-12-10'),
        previous: Joi.object({ from: Joi.string(), to: Joi.string() }),
        metrics: Joi.array().items(metricValueSchema),
        targets,
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'CatalogMetrics' }),
    },
    errors: [422],
  },
  targets: {
    tag: ADMIN_CATALOG_METRICS_TAG,
    summary: 'Catalogue onboarding targets',
    description: 'SKU and brand targets used by `GET /v1/admin/catalog/metrics`. Null = no target.',
    auth: AUTH_ADMIN,
    permission: 'catalogue.manage',
    success: { status: 200, description: 'Targets', data: targets, headers: VERSION_ETAG },
  },
  setTargets: {
    tag: ADMIN_CATALOG_METRICS_TAG,
    summary: 'Set the catalogue onboarding targets',
    description:
      'Replaces both targets (null clears one) with a `reason`; audited (`product.metrics_targets`). Send the last `version` as `If-Match`.',
    auth: AUTH_ADMIN,
    permission: 'catalogue.manage',
    headers: { ...IF_MATCH, ...IDEMPOTENCY_KEY },
    requestExample: { skuTarget: 1200, brandTarget: 80, reason: 'FY27 onboarding plan, Q1 target' },
    success: { status: 200, description: 'Saved', data: targets, headers: VERSION_ETAG },
    errors: [409, 422],
    errorExamples: { 409: versionConflict },
  },
};
