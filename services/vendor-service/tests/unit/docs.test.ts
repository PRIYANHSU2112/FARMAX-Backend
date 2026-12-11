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

/** Swagger completeness: every route of vendor-service is documented the same way. */
describe('vendor Swagger', async () => {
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

  it('has the admin settlement routes and hides internal ones', () => {
    expect(ops.length).toBeGreaterThan(40);
    expect(ops.filter((o) => o.at.includes('/internal/'))).toEqual([]);
    for (const prefix of ['/admin/settlements/'])
      expect(
        ops.some((o) => o.at.includes(` ${prefix}`)),
        prefix,
      ).toBe(true);
  });

  it('each operation has a declared tag, a summary and a 2xx answer with a schema', () => {
    const declared = new Set(spec.tags.map((t) => t.name));
    const bad = ops
      .filter(({ op }) => {
        const ok = Object.entries(op.responses ?? {}).find(([code]) => code.startsWith('2'));
        const files = ok?.[1].content !== undefined && !('application/json' in ok[1].content);
        return (
          op.tags?.length !== 1 ||
          !declared.has(op.tags[0] ?? '') ||
          (op.summary ?? '') === '' ||
          ok === undefined ||
          (!files && ok[0] !== '204' && ok[1].content?.['application/json']?.schema === undefined)
        );
      })
      .map((o) => o.at);
    expect(bad).toEqual([]);
  });

  it('only health is public; every other route asks for a bearer token', () => {
    const open = ops.filter(({ op }) => (op.security ?? []).length === 0).map((o) => o.at);
    expect(open.every((at) => at.includes('health'))).toBe(true);
  });
});
