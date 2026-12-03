import type { RouteDocs } from '@farmx/common/server';

export const ADMIN_TAG = 'Admin Search · Indexes';

const AUTH =
  'Bearer access token of an `INTERNAL` (staff) user with full scope; the permission must be held **GLOBALLY**.';

const INDEX_ROW = {
  name: 'products',
  alias: 'farmx-products',
  index: 'farmx-products-v2',
  docs: 1840,
  vectors: true,
  vectorsReady: true,
  embeddingModel: 'text-embedding-3-small',
  embeddingDims: 512,
  reindexNeeded: false,
  tasks: { pending: 3, running: 0, done: 2210, failed: 1 },
  reindex: {
    status: 'DONE',
    attempts: 0,
    lastError: null,
    startedAt: '2026-12-02T05:00:00.000Z',
    progress: {
      index: 'farmx-products-v2',
      previous: 'farmx-products-v1',
      after: null,
      done: 1840,
    },
    updatedAt: '2026-12-02T05:03:10.000Z',
  },
};

export const INDEXING_DOCS = {
  indexes: {
    tag: ADMIN_TAG,
    summary: 'Search indexes and their health',
    description:
      'One row per index: the live version behind the alias, doc count, whether vectors are usable (built with the model + dims in env), whether a reindex is needed (mappings changed, or the embedding model changed), task counts and the last reindex. `opensearchDiskUsedPct` (0–100) warns before OpenSearch turns indexes read-only (~95 %).',
    auth: AUTH,
    permission: 'search.admin',
    success: {
      status: 200,
      description: 'Indexes',
      example: { success: true, data: { indexes: [INDEX_ROW], opensearchDiskUsedPct: 41 } },
    },
  },
  reindex: {
    tag: ADMIN_TAG,
    summary: 'Rebuild one index (blue/green)',
    description:
      'Queues a full rebuild: a new version `v(N+1)` is filled from the owner service, the alias moves atomically, every change made meanwhile is re-applied, and the old version is dropped. Search keeps answering from the old version until the swap. Vectors are reused when the text and the embedding model are unchanged. Audited.',
    auth: AUTH,
    permission: 'search.admin',
    rateLimit: '30 per user per minute',
    errors: [404, 409, 422],
    requestExample: { reason: 'Embedding model changed in env' },
    errorExamples: {
      409: {
        message: 'A reindex of this index is already queued or running',
        details: { reason: 'REINDEX_IN_PROGRESS' },
      },
    },
    success: {
      status: 200,
      description: 'Queued',
      example: { success: true, data: { name: 'products', status: 'PENDING' } },
    },
  },
  tasks: {
    tag: ADMIN_TAG,
    summary: 'Index tasks by status (default FAILED)',
    description:
      'One task per entity. A task is retried with backoff (30 s → 1 h) and becomes FAILED after 8 attempts; the next change of that entity revives it automatically.',
    auth: AUTH,
    permission: 'search.admin',
    success: {
      status: 200,
      description: 'Tasks (keyset paging)',
      paginated: true,
      example: {
        success: true,
        data: [
          {
            id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8c01',
            type: 'PRODUCT',
            entityId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8c02',
            status: 'FAILED',
            attempts: 8,
            lastError: 'owner /internal/products/search-docs → 503',
            nextAttemptAt: '2026-12-02T06:00:00.000Z',
            updatedAt: '2026-12-02T05:00:00.000Z',
          },
        ],
        meta: { nextCursor: null, limit: 20 },
      },
    },
  },
  retry: {
    tag: ADMIN_TAG,
    summary: 'Retry FAILED tasks',
    description: 'By `ids`, or every FAILED task of one `type` (exactly one of the two). Audited.',
    auth: AUTH,
    permission: 'search.admin',
    rateLimit: '30 per user per minute',
    errors: [422],
    requestExample: { type: 'PRODUCT', reason: 'product-service was down' },
    success: {
      status: 200,
      description: 'Retried',
      example: { success: true, data: { retried: 12 } },
    },
  },
  retryOne: {
    tag: ADMIN_TAG,
    summary: 'Retry one FAILED task',
    description:
      'Moves one FAILED task back to PENDING (attempts reset). The admin panel calls it once per selected row. Audited.',
    auth: AUTH,
    permission: 'search.admin',
    rateLimit: '30 per user per minute',
    errors: [404, 409, 422],
    requestExample: { reason: 'product-service was down' },
    errorExamples: {
      409: {
        message: 'This task is PENDING, not FAILED',
        details: { reason: 'TASK_NOT_FAILED' },
      },
    },
    success: {
      status: 200,
      description: 'Queued again',
      example: {
        success: true,
        data: { id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8c01', status: 'PENDING' },
      },
    },
  },
} satisfies Record<string, RouteDocs>;
