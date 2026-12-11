import { describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

describe('OpenAPI spec (merged by the gateway)', () => {
  it('publishes every public / admin route with docs and hides internal + metrics', async () => {
    const app = await buildApp({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: 'postgresql://test:test@localhost:5432/farmx_test',
    });
    const res = await app.inject({ method: 'GET', url: '/api-docs.json' });
    await app.close();
    expect(res.statusCode).toBe(200);
    const spec = res.json<{ paths: Record<string, Record<string, { tags?: string[] }>> }>();
    const paths = Object.keys(spec.paths);
    for (const p of [
      '/search',
      '/search/suggest',
      '/search/history',
      '/admin/search/indexes',
      '/admin/search/indexes/{name}/reindex',
      '/admin/search/tasks',
      '/admin/search/tasks/retry',
      '/admin/search/analytics',
      '/admin/search/metrics',
      '/assistant/messages',
      '/assistant/conversations',
      '/assistant/conversations/{id}/messages',
      '/assistant/conversations/{id}',
    ])
      expect(paths).toContain(p);
    // Prometheus /metrics stays hidden; the D-76 admin metrics route is documented.
    expect(paths.some((p) => p.includes('internal') || p === '/metrics')).toBe(false);
    expect(spec.paths['/search']?.get?.tags).toEqual(['Search']);
    expect(spec.paths['/assistant/messages']?.post?.tags).toEqual(['Assistant']);
  });
});
