import { metricValueSchema } from '@farmx/common/metrics';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

export const SEARCH_TAG = 'Search';
export const ADMIN_ANALYTICS_TAG = 'Admin Search · Analytics';

const AUTH_OPTIONAL =
  'Optional. No token → public products, medicines and diseases only. A CUSTOMER also finds their own orders and prescriptions. Staff find what their permissions allow (`catalogue.view` non-public catalogue · `warehouse.view` / `inventory.view` per warehouse · `orders.view` · `vets.view` all prescriptions, `vets.consult` own). A bad token is 401.';

const ITEM = {
  type: 'products',
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8d01',
  score: 0.92,
  title: 'Enrofloxacin 10% Oral Solution',
  subtitle: 'Vetmed',
  facts: {
    code: 'FXP-000123',
    slug: 'enrofloxacin-10-oral-solution',
    imageUrl: 'https://cdn.farmx.in/p/123.webp',
    isMedicine: true,
    isPrescriptionRequired: true,
    drugSchedule: 'H',
    minPrice: '420.00',
    maxPrice: '1650.00',
    ratingAvg: '4.40',
    ratingCount: 18,
    status: 'PUBLISHED',
    isPublic: true,
  },
};

export const SEARCH_DOCS = {
  search: {
    tag: SEARCH_TAG,
    summary:
      'Search products, medicines, diseases, warehouses, inventory, orders and prescriptions',
    description: [
      'Results come **grouped by type** (scores of different types are never compared). One type → up to `limit` (≤ 50) cards and a `nextCursor`; several types → up to 20 cards each, no cursor. Paging stops at 100 results.',
      '`mode=auto` decides per type: a code (FXP-…, ORD-…, RX-…, SKU, barcode) → keyword with exact-code boost; products / medicines / diseases → **hybrid** (BM25 + vectors); everything else → keyword (typo-tolerant, Hindi + Hinglish synonyms). `exact` matches codes only. `semantic` / `hybrid` apply to products, medicines and diseases; other types answer keyword.',
      'When the query vector is unavailable (OpenAI slow or down) the answer falls back to keyword and `degraded` is true. Types the caller may not see are simply absent.',
    ].join('\n\n'),
    auth: AUTH_OPTIONAL,
    rateLimit: '300 per IP per minute (anonymous) · 120 per user per minute',
    public: true,
    errors: [422, 503],
    success: {
      status: 200,
      description: 'Groups of cards',
      example: {
        success: true,
        data: {
          groups: [
            { type: 'products', mode: 'HYBRID', total: 7, items: [ITEM], nextCursor: null },
            {
              type: 'diseases',
              mode: 'HYBRID',
              total: 1,
              items: [
                {
                  type: 'diseases',
                  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8d02',
                  score: 0.71,
                  title: 'Chronic Respiratory Disease',
                  subtitle: null,
                  facts: { slug: 'crd', iconUrl: null, isActive: true },
                },
              ],
              nextCursor: null,
            },
          ],
          degraded: false,
          tookMs: 38,
        },
      },
    },
  },
  suggest: {
    tag: SEARCH_TAG,
    summary: 'Type-ahead suggestions',
    description:
      'Product and disease titles that start with what was typed (≥ 2 chars), plus up to 3 of the caller’s own recent searches. Not logged.',
    auth: AUTH_OPTIONAL,
    rateLimit: '600 per IP or user per minute',
    public: true,
    errors: [422, 503],
    success: {
      status: 200,
      description: 'Suggestions',
      example: {
        success: true,
        data: {
          suggestions: [{ type: 'products', id: ITEM.id, text: 'Enrofloxacin 10% Oral Solution' }],
          recent: ['enrofloxacin'],
        },
      },
    },
  },
  history: {
    tag: SEARCH_TAG,
    summary: 'My recent searches',
    description:
      'The caller’s 20 latest distinct queries (phone numbers and long digit runs are masked).',
    auth: 'Bearer access token (full scope) of a CUSTOMER or a staff user.',
    rateLimit: '60 per user per minute',
    success: {
      status: 200,
      description: 'Recent searches',
      example: {
        success: true,
        data: [{ query: 'enrofloxacin', searchedAt: '2026-12-02T05:10:00.000Z' }],
      },
    },
  },
  clearHistory: {
    tag: SEARCH_TAG,
    summary: 'Clear my search history',
    description: 'Detaches every logged search from the caller (analytics keep the anonymous row).',
    auth: 'Bearer access token (full scope) of a CUSTOMER or a staff user.',
    rateLimit: '60 per user per minute',
    success: {
      status: 200,
      description: 'Cleared',
      example: { success: true, data: { cleared: 14 } },
    },
  },
  analytics: {
    tag: ADMIN_ANALYTICS_TAG,
    summary: 'Search analytics',
    description:
      'Volume, zero-result rate, degraded rate (keyword fallback), latency p50 / p95 (ms), searches per mode, and the top 20 / zero-result 20 queries. `from` and `to` are India days (YYYY-MM-DD, `to` included), required, at most 92 days apart (same range as the admin panel date picker).',
    auth: 'Bearer access token of an `INTERNAL` (staff) user with full scope; the permission must be held **GLOBALLY**.',
    permission: 'search.admin',
    errors: [422],
    success: {
      status: 200,
      description: 'Analytics',
      example: {
        success: true,
        data: {
          from: '2026-11-01',
          to: '2026-11-30',
          searches: 12840,
          zeroResultPct: 6.4,
          degradedPct: 1.2,
          latencyMs: { p50: 31, p95: 142 },
          byMode: { HYBRID: 9050, KEYWORD: 3700, EXACT: 90 },
          topQueries: [{ query: 'enrofloxacin', count: 412 }],
          zeroResultQueries: [{ query: 'gumboro booster', count: 37 }],
        },
      },
    },
  },
  metrics: {
    tag: ADMIN_ANALYTICS_TAG,
    summary: 'Search-to-fill (#10) and zero results (#11), customers only',
    description:
      'Signed-in customer searches between two India days (both inclusive, at most 92 apart), each against the period of the same length just before. `searchToFill` = searches followed by a paid order of the same customer placed within 24 h ÷ searches (orders come from `order.placed.v1` / `order.paid.v1`, kept 92 days, plus a one-time backfill). `zeroResults` = searches with no result ÷ searches, with the top 20 zero-result queries (masked). `zeroInStock` (results but none in stock) is not available: the product search index holds no stock. Cached 1 h.',
    auth: 'Bearer access token of an `INTERNAL` (staff) user with full scope; the permission must be held **GLOBALLY**.',
    permission: 'catalogue.view',
    errors: [422],
    success: {
      status: 200,
      description: 'Metrics',
      data: Joi.object({
        from: Joi.string().example('2026-11-11'),
        to: Joi.string().example('2026-12-10'),
        previous: Joi.object({ from: Joi.string(), to: Joi.string() }),
        metrics: Joi.array().items(metricValueSchema),
        zeroTerms: Joi.array().items(
          Joi.object({
            query: Joi.string().example('gumboro booster'),
            searches: Joi.number().integer(),
          }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'SearchLiquidityMetrics' }),
    },
  },
} satisfies Record<string, RouteDocs>;
