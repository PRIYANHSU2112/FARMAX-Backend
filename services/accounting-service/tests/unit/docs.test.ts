import { afterAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

interface Operation {
  tags?: string[];
  summary?: string;
  security?: unknown[];
  responses?: Record<string, { content?: Record<string, { schema?: unknown }> }>;
}
interface Spec {
  tags: { name: string }[];
  paths: Record<string, Record<string, Operation>>;
}

/** Swagger completeness: every route of accounting-service is documented the same way. */
describe('accounting Swagger', async () => {
  const app = await buildApp({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgresql://test:test@localhost:5432/farmx_test',
  });
  afterAll(() => app.close());
  const spec = (await app.inject({ method: 'GET', url: '/api-docs.json' })).json<Spec>();
  const ops = Object.entries(spec.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, op]) => ({ at: `${method.toUpperCase()} ${path}`, op })),
  );

  it('has every accounting route', () => {
    expect(ops.filter((o) => o.at.includes(' /admin/accounting/'))).toHaveLength(47);
  });

  it('each operation has a declared tag, a summary and a 2xx answer with a schema', () => {
    const declared = new Set(spec.tags.map((t) => t.name));
    const bad = ops
      .filter(({ op }) => {
        const ok = Object.entries(op.responses ?? {}).find(([code]) => code.startsWith('2'));
        return (
          op.tags?.length !== 1 ||
          !declared.has(op.tags[0] ?? '') ||
          (op.summary ?? '') === '' ||
          ok?.[1].content?.['application/json']?.schema === undefined
        );
      })
      .map((o) => o.at);
    expect(bad).toEqual([]);
  });

  it('only health is public', () => {
    expect(
      ops.filter(({ op, at }) => (op.security ?? []).length === 0 && !at.includes('health')),
    ).toEqual([]);
  });
});
