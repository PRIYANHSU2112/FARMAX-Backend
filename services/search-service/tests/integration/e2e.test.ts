import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import type { EventEnvelope } from '@farmx/infra/events';
import type { DiseaseSearchDocV1, ProductSearchDocV1, SearchDocsPage } from '@farmx/infra/search';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, data, fakeEmbedder, staff } from './harness.js';

/**
 * E2E against a REAL OpenSearch + Postgres (local only):
 *   SEARCH_E2E=1 SEARCH_IT_DATABASE_URL=postgresql://farmx:farmx@127.0.0.1:5433/farmx \
 *   OPENSEARCH_URL=http://127.0.0.1:9200 pnpm --filter @farmx/search-service test
 * Owner services are an in-memory fake (their routes have their own tests); vectors are
 * deterministic 3-d test vectors. The `farmx-*` indexes of that OpenSearch are recreated.
 */
const OS = process.env.OPENSEARCH_URL ?? 'http://127.0.0.1:9200';
const e2e = process.env.SEARCH_E2E === '1' && DB_URL !== undefined ? describe : describe.skip;

const product = (
  id: string,
  name: string,
  over: Partial<ProductSearchDocV1> = {},
): ProductSearchDocV1 => ({
  id,
  productCode: `FXP-${id.slice(0, 6)}`,
  slug: id,
  name,
  genericName: null,
  shortDescription: null,
  description: null,
  indications: null,
  brandId: randomUUID(),
  brandName: 'Vetmed',
  categoryId: randomUUID(),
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
  variants: [
    { id: randomUUID(), sku: `SKU-${id.slice(0, 6)}`, barcode: null, name: '1 L', isActive: true },
  ],
  imageUrl: null,
  minPrice: null,
  maxPrice: null,
  ratingAvg: null,
  ratingCount: 0,
  ...over,
});

/** Mutable owner state: what product-service "has" right now. */
const owner = {
  products: new Map<string, ProductSearchDocV1>(),
  diseases: new Map<string, DiseaseSearchDocV1>(),
  clock: 1_800_000_000_000_000,
};
const pageOf = <T extends { id: string }>(
  map: Map<string, T>,
  ids: readonly string[],
): SearchDocsPage<T> => ({
  asOf: String((owner.clock += 1_000)),
  docs: ids.flatMap((id) => {
    const doc = map.get(id);
    return doc === undefined ? [] : [doc];
  }),
  deleted: ids.filter((id) => !map.has(id)),
  nextAfter: null,
});
const fakeOwners = {
  byIds: (type: string, ids: readonly string[]) =>
    Promise.resolve(type === 'PRODUCT' ? pageOf(owner.products, ids) : pageOf(owner.diseases, ids)),
  page: (type: string, after: string | null) => {
    const map: Map<string, { id: string }> =
      type === 'PRODUCT'
        ? owner.products
        : type === 'DISEASE'
          ? owner.diseases
          : new Map<string, { id: string }>();
    const ids = [...map.keys()].sort().filter((id) => after === null || id > after);
    return Promise.resolve({ ...pageOf(map, ids), deleted: [] });
  },
  variantFacts: () => Promise.resolve([]),
};

/** "cough" texts point the same way, so the PRIVATE doc is the nearest neighbour. */
const vectorOf = (text: string) =>
  /secret/i.test(text) ? [1, 0.01, 0] : /cough/i.test(text) ? [0.9, 0.3, 0] : [0, 0, 1];

e2e('E2E: events → worker → OpenSearch → search (real OpenSearch 3.x)', () => {
  let app: FastifyInstance;
  const embedder = fakeEmbedder(vectorOf);
  const pub = randomUUID();
  const secret = randomUUID();
  const disease = randomUUID();

  const deliver = (type: string, payload: unknown) => {
    const env: EventEnvelope = {
      id: randomUUID(),
      type,
      version: 1,
      occurredAt: new Date().toISOString(),
      source: 'product-service',
      correlationId: randomUUID(),
      data: payload,
    };
    return app.diContainer.resolve('eventsRuntime').handler()(env);
  };
  const refresh = () => fetch(`${OS}/farmx-*/_refresh`, { method: 'POST' });
  const ids = (res: Awaited<ReturnType<typeof call>>, type = 'products') =>
    data<{ groups: { type: string; items: { id: string }[] }[] }>(res)
      .groups.find((g) => g.type === type)
      ?.items.map((i) => i.id) ?? [];

  beforeAll(async () => {
    await fetch(`${OS}/farmx-*`, { method: 'DELETE' });
    app = await buildTestApp({ embedder, ownerClient: fakeOwners }, { OPENSEARCH_URL: OS });
    const db = app.diContainer.resolve('db');
    await db.$executeRaw`TRUNCATE search_index_tasks`;
    await app.diContainer.resolve('indexStore').bootstrap();
    owner.products.set(
      pub,
      product(pub, 'Cough Relief Syrup', { description: 'cough syrup for birds' }),
    );
    owner.products.set(
      secret,
      product(secret, 'Secret cough formula', { status: 'SUSPENDED', isPublic: false }),
    );
    owner.diseases.set(disease, {
      id: disease,
      name: 'Chronic Respiratory Disease',
      slug: 'crd',
      description: 'cough, nasal discharge',
      iconUrl: null,
      isActive: true,
      isPublic: true,
    });
    await deliver('product.updated.v1', { productId: pub });
    await deliver('product.updated.v1', { productId: secret });
    await deliver('product.disease_changed.v1', { diseaseId: disease });
    await app.diContainer.resolve('indexWorker').runOnce();
    await refresh();
  }, 60_000);

  afterAll(async () => {
    await app.close();
  });

  it('bootstrap: aliases + vectors ready (index _meta = configured model + dims)', () => {
    const state = app.diContainer.resolve('indexStore').state('products');
    expect(state).toMatchObject({ index: 'farmx-products-v1', vectorsReady: true, stale: false });
  });

  it('ACL leak test: the private doc is the nearest vector, yet anonymous callers never see it', async () => {
    for (const mode of ['hybrid', 'semantic', 'keyword']) {
      const res = await call(app, 'GET', `/search?q=cough&types=products&mode=${mode}`, null);
      expect(res.statusCode).toBe(200);
      expect(ids(res)).toEqual([pub]);
    }
    const res = await call(
      app,
      'GET',
      '/search?q=cough&types=products&mode=hybrid',
      staff(['catalogue.view']),
    );
    expect(ids(res).sort()).toEqual([pub, secret].sort());
  });

  it('typo tolerance + Hinglish synonyms', async () => {
    expect(
      ids(await call(app, 'GET', '/search?q=coguh&types=products&mode=keyword', null)),
    ).toEqual([pub]);
    expect(
      ids(
        await call(app, 'GET', '/search?q=resperatory&types=diseases&mode=keyword', null),
        'diseases',
      ),
    ).toEqual([disease]);
  });

  it('a gone product is deleted, and a stale write after it cannot bring it back', async () => {
    owner.products.delete(pub);
    await deliver('product.updated.v1', { productId: pub });
    await app.diContainer.resolve('indexWorker').runOnce();
    await refresh();
    expect(ids(await call(app, 'GET', '/search?q=cough&types=products', null))).toEqual([]);
    const store = app.diContainer.resolve('indexStore');
    const stale = await store.write(
      'farmx-products',
      [{ id: pub, source: { title: 'old', isPublic: true } }],
      [],
      1,
    );
    expect(stale.ok.has(pub)).toBe(true); // 409 = a newer version (the delete) already won
    await refresh();
    expect(ids(await call(app, 'GET', '/search?q=cough&types=products', null))).toEqual([]);
    owner.products.set(
      pub,
      product(pub, 'Cough Relief Syrup', { description: 'cough syrup for birds' }),
    );
    await deliver('product.updated.v1', { productId: pub });
    await app.diContainer.resolve('indexWorker').runOnce();
    await refresh();
  });

  it('blue/green reindex: alias moves to v2, docs kept, unchanged vectors reused (no OpenAI calls)', async () => {
    embedder.embed.mockClear();
    const admin = staff(['search.admin']);
    expect(
      (
        await call(app, 'POST', '/admin/search/indexes/products/reindex', admin, {
          reason: 'e2e rebuild',
        })
      ).statusCode,
    ).toBe(200);
    expect(await app.diContainer.resolve('indexWorker').runReindexOnce()).toBe(true);
    await refresh();
    expect(app.diContainer.resolve('indexStore').state('products').index).toBe('farmx-products-v2');
    expect(embedder.embed).not.toHaveBeenCalled();
    expect(ids(await call(app, 'GET', '/search?q=cough&types=products', null))).toEqual([pub]);
    const old = await fetch(`${OS}/farmx-products-v1`, { method: 'HEAD' });
    expect(old.status).toBe(404);
  });

  it('latency on real OpenSearch (in-process, warm): every p95 under the 200 ms rule', async () => {
    const measure = async (url: string) => {
      for (let i = 0; i < 15; i++) await call(app, 'GET', url, null); // warm-up: JIT, keep-alive
      const times: number[] = [];
      for (let i = 0; i < 100; i++) {
        const t = performance.now();
        await call(app, 'GET', url, null);
        times.push(performance.now() - t);
      }
      times.sort((a, b) => a - b);
      const at = (p: number) => times[Math.floor(times.length * p)] ?? 0;
      return { p50: at(0.5), p95: at(0.95) };
    };
    const results = {
      keyword: await measure('/search?q=syrup&mode=keyword'),
      hybrid: await measure('/search?q=cough%20syrup&types=products&mode=hybrid'),
      suggest: await measure('/search/suggest?q=cou'),
    };
    // Printed for the delivery report (this host reaches OpenSearch through Docker Desktop's proxy).
    for (const [name, r] of Object.entries(results))
      process.stdout.write(`[perf] ${name} p50=${r.p50.toFixed(1)}ms p95=${r.p95.toFixed(1)}ms\n`);
    for (const r of Object.values(results)) expect(r.p95).toBeLessThan(200);
  });
});
