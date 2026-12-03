import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { clientIp } from '../../src/middleware/guards.js';
import {
  buildTestApp,
  call,
  customer,
  data,
  errorOf,
  fakeEmbedder,
  fakeOpenSearch,
  staff,
} from './harness.js';

interface Group {
  type: string;
  mode: string;
  total: number;
  items: { id: string; title: unknown; facts: Record<string, unknown> }[];
  nextCursor: string | null;
}
interface SearchData {
  groups: Group[];
  degraded: boolean;
}

/** OpenSearch fake + an index state where products / diseases have vectors ready. */
const harness = async (embedder = fakeEmbedder(), vectorsReady = true) => {
  const os = fakeOpenSearch((path) =>
    path.startsWith('/farmx-products')
      ? [
          {
            _id: 'p1',
            _score: 2,
            _source: { title: 'Enrofloxacin 10%', subtitle: 'Vetmed', code: 'FXP-1' },
          },
        ]
      : [],
  );
  const app = await buildTestApp({
    openSearch: os,
    embedder,
    indexStore: {
      state: (name: string) => ({
        index: `farmx-${name}-v1`,
        vectorsReady: vectorsReady && (name === 'products' || name === 'diseases'),
        stale: false,
        embeddingModel: 'test-embedding',
        embeddingDims: 3,
      }),
      healthCheck: () => Promise.resolve(),
      diskUsedRatio: () => Promise.resolve(0.2),
    },
  });
  const searchCalls = () => os.calls.filter((c) => c.path.includes('/_search'));
  const filtersOf = (index: string) => {
    const c = searchCalls().find((x) => x.path.startsWith(`/farmx-${index}/`));
    return c === undefined ? undefined : JSON.stringify(c.body);
  };
  return { app, os, embedder, searchCalls, filtersOf };
};

describe('GET /search', () => {
  let h: Awaited<ReturnType<typeof harness>>;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(async () => {
    await h.app.close();
  });

  it('anonymous: only public products + diseases are queried, each with the isPublic filter', async () => {
    h.os.calls.length = 0;
    const res = await call(h.app, 'GET', '/search?q=enrofloxacin', null);
    expect(res.statusCode).toBe(200);
    const body = data<SearchData>(res);
    expect(body.groups.map((g) => g.type)).toEqual(['products', 'diseases']);
    expect(body.groups[0]?.items[0]).toMatchObject({
      id: 'p1',
      title: 'Enrofloxacin 10%',
      facts: { code: 'FXP-1' },
    });
    expect(h.searchCalls()).toHaveLength(2);
    expect(h.filtersOf('products')).toContain('"isPublic":true');
    expect(h.filtersOf('orders')).toBeUndefined();
    expect(h.searchCalls().every((c) => !('post_filter' in c.body))).toBe(true);
  });

  it('hybrid: the masked query is embedded, the pipeline is set, the ACL is in the kNN pre-filter', async () => {
    h.os.calls.length = 0;
    h.embedder.embed.mockClear();
    const res = await call(
      h.app,
      'GET',
      '/search?q=cough%20medicine%20for%20chicks&types=products',
      null,
    );
    expect(res.statusCode).toBe(200);
    expect(data<SearchData>(res).groups[0]?.mode).toBe('HYBRID');
    const [c] = h.searchCalls();
    expect(c?.path).toContain('search_pipeline=farmx-hybrid');
    expect(JSON.stringify(c?.body)).toMatch(
      /"knn":\{"embedding":\{"vector":\[1,0,0\],"k":100,"filter":\{"bool":\{"filter":\[\{"term":\{"isPublic":true\}\}\]/,
    );
    expect(h.embedder.embed).toHaveBeenCalledWith(['cough medicine for chicks'], expect.anything());
  });

  it('codes are keyword (never embedded)', async () => {
    h.embedder.embed.mockClear();
    const res = await call(h.app, 'GET', '/search?q=FXP-000123', null);
    expect(data<SearchData>(res).groups.every((g) => g.mode === 'KEYWORD')).toBe(true);
    expect(h.embedder.embed).not.toHaveBeenCalled();
  });

  it('customer: own orders + prescriptions; staff: only what their grants allow', async () => {
    h.os.calls.length = 0;
    const me = customer();
    await call(h.app, 'GET', '/search?q=urea', me);
    expect(h.filtersOf('orders')).toContain(`"customerUserId":"${me}"`);
    expect(h.filtersOf('prescriptions')).toContain(`"farmerUserId":"${me}"`);
    expect(h.filtersOf('inventory')).toBeUndefined();

    h.os.calls.length = 0;
    const clerk = staff([], { w1: ['inventory.view'] });
    await call(h.app, 'GET', '/search?q=urea', clerk);
    expect(h.filtersOf('inventory')).toContain('"terms":{"warehouseId":["w1"]}');
    expect(h.filtersOf('orders')).toBeUndefined();
    expect(h.filtersOf('warehouses')).toBeUndefined();
  });

  it('validates input: cursor needs one type; a bad token is 401, not anonymous', async () => {
    const r1 = await call(h.app, 'GET', '/search?q=x&cursor=eyJvIjoyMH0', null);
    expect(r1.statusCode).toBe(422);
    expect(errorOf(r1).details).toMatchObject({ issues: [{ path: 'cursor' }] });
    expect((await call(h.app, 'GET', '/search', null)).statusCode).toBe(422);
    expect((await call(h.app, 'GET', '/search?q=x&types=bogus', null)).statusCode).toBe(422);
    expect((await call(h.app, 'GET', '/search?q=x', 'not-a-user')).statusCode).toBe(401);
  });
});

describe('degraded + outages', () => {
  it('OpenAI slow / down → keyword answer with degraded=true', async () => {
    const embedder = fakeEmbedder();
    embedder.embed.mockRejectedValue(new Error('timeout'));
    const h = await harness(embedder);
    const res = await call(h.app, 'GET', '/search?q=cough%20remedy&types=products', null);
    expect(res.statusCode).toBe(200);
    expect(data<SearchData>(res)).toMatchObject({ degraded: true, groups: [{ mode: 'KEYWORD' }] });
    await h.app.close();
  });

  it('OpenSearch down → 503 in the standard envelope', async () => {
    const h = await harness();
    h.os.request.mockRejectedValue(new Error('ECONNREFUSED'));
    const res = await call(h.app, 'GET', '/search?q=x', null);
    expect(res.statusCode).toBe(503);
    await h.app.close();
  });
});

describe('auth on personal and admin routes', () => {
  let h: Awaited<ReturnType<typeof harness>>;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(async () => {
    await h.app.close();
  });

  it('history needs a signed-in user', async () => {
    expect((await call(h.app, 'GET', '/search/history', null)).statusCode).toBe(401);
    expect((await call(h.app, 'DELETE', '/search/history', null)).statusCode).toBe(401);
  });

  it('admin routes need GLOBAL search.admin (customers and warehouse-scoped staff are 403)', async () => {
    for (const token of [
      customer(),
      staff(['catalogue.view']),
      staff([], { w1: ['search.admin'] }),
    ]) {
      expect((await call(h.app, 'GET', '/admin/search/indexes', token)).statusCode).toBe(403);
      const r = await call(h.app, 'POST', '/admin/search/indexes/products/reindex', token, {
        reason: 'test run',
      });
      expect(r.statusCode).toBe(403);
    }
    const admin = staff(['search.admin']);
    expect(
      (
        await call(h.app, 'POST', '/admin/search/indexes/nope/reindex', admin, {
          reason: 'test run',
        })
      ).statusCode,
    ).toBe(422);
    expect((await call(h.app, 'GET', '/admin/search/analytics', admin)).statusCode).toBe(422);
    // Shared stats range: India days, at most 92 days, `to` not before `from`.
    for (const range of [
      'from=2026-01-01&to=2026-06-30',
      'from=2026-02-10&to=2026-02-01',
      'from=2026-02-01T00:00:00Z&to=2026-02-02',
    ])
      expect((await call(h.app, 'GET', `/admin/search/analytics?${range}`, admin)).statusCode).toBe(
        422,
      );
    expect(
      (
        await call(h.app, 'POST', '/admin/search/tasks/not-a-uuid/retry', admin, {
          reason: 'test run',
        })
      ).statusCode,
    ).toBe(422);
  });

  it('suggest: ≥ 2 chars, titles from public products / diseases', async () => {
    expect((await call(h.app, 'GET', '/search/suggest?q=e', null)).statusCode).toBe(422);
    const res = await call(h.app, 'GET', '/search/suggest?q=enro', null);
    expect(res.statusCode).toBe(200);
    expect(data<{ suggestions: unknown[]; recent: unknown[] }>(res)).toMatchObject({
      suggestions: [{ type: 'products', id: 'p1', text: 'Enrofloxacin 10%' }],
      recent: [],
    });
  });
});

describe('client IP behind the gateway', () => {
  it('trusts only the last X-Forwarded-For hop (the one the gateway appended)', () => {
    const req = (xff?: string) =>
      ({
        headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
        socket: { remoteAddress: '10.0.0.9' },
      }) as never;
    expect(clientIp(req('6.6.6.6, 203.0.113.9'))).toBe('203.0.113.9');
    expect(clientIp(req())).toBe('10.0.0.9');
    vi.restoreAllMocks();
  });
});
