import type { ProductSearchDocV1 } from '@farmx/infra/search';
import { describe, expect, it, vi } from 'vitest';

import { Metrics } from '../../src/adapters/metrics.js';
import { OpenSearch } from '../../src/adapters/opensearch.js';
import { indexingEventHandlers } from '../../src/features/indexing/indexing.events.js';
import { INDEXES, contentHashOf } from '../../src/features/indexing/indexing.indexes.js';
import type {
  ClaimedTask,
  IndexingRepository,
} from '../../src/features/indexing/indexing.repository.js';
import { IndexStore } from '../../src/features/indexing/indexing.store.js';
import { IndexWorker } from '../../src/features/indexing/indexing.worker.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

const product = (id: string, over: Partial<ProductSearchDocV1> = {}): ProductSearchDocV1 => ({
  id,
  productCode: `FXP-${id}`,
  slug: id,
  name: `Product ${id}`,
  genericName: null,
  shortDescription: null,
  description: 'for cough',
  indications: null,
  brandId: 'b',
  brandName: 'Brand',
  categoryId: 'c',
  manufacturerName: null,
  tags: [],
  ingredients: [],
  diseases: [],
  drugSchedule: 'OTC',
  isMedicine: false,
  isPrescriptionRequired: false,
  status: 'PUBLISHED',
  isActive: true,
  isPublic: true,
  variants: [{ id: `v-${id}`, sku: `SKU-${id}`, barcode: null, name: '100 ml', isActive: true }],
  imageUrl: null,
  minPrice: null,
  maxPrice: null,
  ratingAvg: null,
  ratingCount: 0,
  ...over,
});

const task = (entityId: string): ClaimedTask => ({
  id: `t-${entityId}`,
  type: 'PRODUCT',
  entityId,
  attempts: 1,
  startedAt: null,
  progress: null,
});

/** A worker over in-memory fakes; `owned` = task ids the fence still returns. */
const setup = (opts: {
  tasks: ClaimedTask[];
  docs: ProductSearchDocV1[];
  deleted?: string[];
  prior?: Map<string, Record<string, unknown>>;
  owned?: Set<string>;
  failIds?: string[];
  ownerFails?: boolean;
}) => {
  const repo = {
    failCrashLoops: vi.fn(async () => 0),
    claim: vi.fn(async () => opts.tasks),
    renew: vi.fn(
      async (ids: readonly string[]) => new Set(ids.filter((i) => opts.owned?.has(i) ?? true)),
    ),
    finishOk: vi.fn(async () => undefined),
    finishFailed: vi.fn(async () => undefined),
    enqueue: vi.fn(async () => undefined),
  };
  const write = vi.fn(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- typed like IndexStore.write
    async (_t: string, docs: { id: string }[], deletes: string[], _v: number) => ({
      ok: new Set([...docs.map((d) => d.id), ...deletes].filter((i) => !opts.failIds?.includes(i))),
      failed: new Map((opts.failIds ?? []).map((i) => [i, 'mapper_parsing_exception: bad'])),
    }),
  );
  const store = {
    state: () => ({ vectorsReady: true }),
    mget: vi.fn(async () => opts.prior ?? new Map()),
    write,
    idsByTerms: vi.fn(async () => ['w1:v-p1']),
  };
  const embed = vi.fn(async (texts: readonly string[]) => texts.map(() => [0.5, 0.5, 0.5]));
  const owners = {
    byIds: vi.fn(async () => {
      if (opts.ownerFails === true) throw new Error('owner /internal/products/search-docs → 503');
      return {
        asOf: '1700000000000123',
        docs: opts.docs,
        deleted: opts.deleted ?? [],
        nextAfter: null,
      };
    }),
    variantFacts: vi.fn(async () => []),
  };
  const worker = new IndexWorker({
    indexingRepository: repo as unknown as IndexingRepository,
    indexStore: store as never,
    ownerClient: owners as never,
    embedder: { enabled: true, model: 'm', dims: 3, embed },
    metrics: new Metrics('test'),
    logger,
  });
  return { worker, repo, store, embed, write };
};

describe('IndexWorker (one batch)', () => {
  it('reuses vectors when text + model + dims are unchanged; embeds only the changed doc', async () => {
    const p1 = product('p1');
    const built = INDEXES.products.build(p1, { variants: new Map() });
    const prior = new Map([
      [
        'p1',
        {
          contentHash: contentHashOf(built.embedText ?? '', 'm', 3),
          embedding: [9, 9, 9],
          namesHash: built.namesHash,
        },
      ],
    ]);
    const t = setup({ tasks: [task('p1'), task('p2')], docs: [p1, product('p2')], prior });
    await t.worker.runOnce();
    expect(t.embed).toHaveBeenCalledTimes(1);
    expect(t.embed.mock.calls[0]?.[0]).toHaveLength(1); // p2 only
    const docs = t.write.mock.calls[0]?.[1] as { id: string; source: { embedding: number[] } }[];
    expect(docs.find((d) => d.id === 'p1')?.source.embedding).toEqual([9, 9, 9]);
    expect(t.write.mock.calls[0]?.[3]).toBe(1700000000000123); // version = owner asOf (µs)
    expect(t.repo.finishOk).toHaveBeenCalledWith(['t-p1', 't-p2'], expect.any(String));
  });

  it('a gone or missing entity is deleted with the same version', async () => {
    const t = setup({
      tasks: [task('p1'), task('p2'), task('p3')],
      docs: [product('p1')],
      deleted: ['p2'],
    });
    await t.worker.runOnce();
    expect(t.write.mock.calls[0]?.[2]).toEqual(['p2', 'p3']);
  });

  it('the fence drops only the lost task; the rest of the batch is written', async () => {
    const t = setup({
      tasks: [task('p1'), task('p2')],
      docs: [product('p1'), product('p2')],
      owned: new Set(['t-p1']),
    });
    await t.worker.runOnce();
    const docs = t.write.mock.calls[0]?.[1] as { id: string }[];
    expect(docs.map((d) => d.id)).toEqual(['p1']);
    expect(t.repo.finishOk).toHaveBeenCalledWith(['t-p1'], expect.any(String));
  });

  it('a renamed product fans out its inventory docs before the write', async () => {
    const t = setup({
      tasks: [task('p1')],
      docs: [product('p1', { name: 'New name' })],
      prior: new Map([['p1', { namesHash: 'old', contentHash: 'x', embedding: [1, 1, 1] }]]),
    });
    await t.worker.runOnce();
    expect(t.store.idsByTerms).toHaveBeenCalledWith('farmx-inventory', 'productId', ['p1']);
    expect(t.repo.enqueue).toHaveBeenCalledWith('STOCK', ['w1:v-p1']);
  });

  it('a bulk item error fails that task only; an owner outage fails the group', async () => {
    const one = setup({
      tasks: [task('p1'), task('p2')],
      docs: [product('p1'), product('p2')],
      failIds: ['p2'],
    });
    await one.worker.runOnce();
    expect(one.repo.finishOk).toHaveBeenCalledWith(['t-p1'], expect.any(String));
    expect(one.repo.finishFailed).toHaveBeenCalledWith(
      ['t-p2'],
      expect.any(String),
      expect.stringContaining('mapper'),
    );

    const down = setup({ tasks: [task('p1'), task('p2')], docs: [], ownerFails: true });
    await down.worker.runOnce();
    expect(down.repo.finishFailed).toHaveBeenCalledWith(
      ['t-p1', 't-p2'],
      expect.any(String),
      expect.stringContaining('503'),
    );
  });
});

describe('IndexStore.write: versioned bulk', () => {
  it('409 (newer version stored) and delete 404 (already gone) count as success', async () => {
    const os = new OpenSearch({ config: { OPENSEARCH_URL: 'http://os.test' } as never });
    const bulk = vi.spyOn(os, 'bulk').mockResolvedValue([
      { _id: 'a', status: 201 },
      { _id: 'b', status: 409, error: { type: 'version_conflict_engine_exception' } },
      { _id: 'c', status: 404 },
      { _id: 'd', status: 429, error: { type: 'cluster_block_exception', reason: 'read-only' } },
    ]);
    const store = new IndexStore({
      openSearch: os,
      embedder: { enabled: false, model: 'm', dims: 3, embed: vi.fn() },
      logger,
    });
    const res = await store.write(
      'farmx-products',
      [
        { id: 'a', source: {} },
        { id: 'b', source: {} },
      ],
      ['c', 'd'],
      42,
    );
    expect([...res.ok]).toEqual(['a', 'b', 'c']);
    expect(res.failed.get('d')).toContain('cluster_block_exception');
    const lines = bulk.mock.calls[0]?.[0] as Record<string, Record<string, unknown>>[];
    expect(lines[0]?.index).toMatchObject({ _id: 'a', version: 42, version_type: 'external_gte' });
    expect(lines[4]?.delete).toMatchObject({ _id: 'c', version: 42, version_type: 'external_gte' });
  });
});

describe('event → task mapping', () => {
  it('stock lines become warehouse × variant tasks; a cutover queues an inventory reindex', async () => {
    const repo = { enqueue: vi.fn(async () => undefined), requestReindex: vi.fn(async () => true) };
    const handlers = indexingEventHandlers(repo as unknown as IndexingRepository);
    const tx = {} as never;
    await handlers['warehouse.stock_changed.v1']?.(
      {
        id: 'e1',
        type: 'warehouse.stock_changed.v1',
        version: 1,
        occurredAt: '',
        source: 'warehouse-service',
        correlationId: 'c',
        data: { warehouseId: 'w1', lines: [{ variantId: 'v1' }, { variantId: 'v2' }] },
      },
      tx,
    );
    expect(repo.enqueue).toHaveBeenCalledWith('STOCK', ['w1:v1', 'w1:v2'], tx);
    await handlers['warehouse.stock_cutover.v1']?.(
      {
        id: 'e2',
        type: 'warehouse.stock_cutover.v1',
        version: 1,
        occurredAt: '',
        source: 'x',
        correlationId: 'c',
        data: { phase: 'FROZEN' },
      },
      tx,
    );
    expect(repo.requestReindex).not.toHaveBeenCalled();
    await handlers['warehouse.stock_cutover.v1']?.(
      {
        id: 'e3',
        type: 'warehouse.stock_cutover.v1',
        version: 1,
        occurredAt: '',
        source: 'x',
        correlationId: 'c',
        data: { phase: 'ACTIVE' },
      },
      tx,
    );
    expect(repo.requestReindex).toHaveBeenCalledWith('inventory', tx);
  });

  it('content hash changes with the model or dims (never reuses old-model vectors)', () => {
    expect(contentHashOf('x', 'm', 3)).not.toBe(contentHashOf('x', 'm2', 3));
    expect(contentHashOf('x', 'm', 3)).not.toBe(contentHashOf('x', 'm', 512));
  });

  it('a suspended product stays indexed but not public', () => {
    const built = INDEXES.products.build(product('p9', { status: 'SUSPENDED', isPublic: false }), {
      variants: new Map(),
    });
    expect(built.source).toMatchObject({ isPublic: false, status: 'SUSPENDED', skus: ['SKU-p9'] });
  });
});
