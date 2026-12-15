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
    for (const prefix of ['/admin/settlements/', '/admin/settlements/invoices', '/vendor/settlements/', '/vendor-applications/', '/admin/vendors/applications', '/vendor/onboarding/', '/admin/vendors/agreements', '/vendor/agreements', '/admin/vendors/licences', '/vendor/licences', '/vendor/licences/registry-checks', '/admin/vendors/registry-checks', '/vendor/users', '/vendor/roles/matrix', '/admin/vendors/scorecards', '/vendor/scorecard', '/vendor/product-info', '/admin/vendors/product-info', '/vendor/catalogue', '/admin/vendors/catalogue', '/vendor/quotations', '/vendor/purchase-orders', '/vendor/rate-card', '/admin/vendors/procurement', '/vendor/liquidation', '/admin/vendors/liquidation', '/vendor/demand/', '/vendor/reports', '/vendor/dashboard', '/vendor/search'])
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

  // D-79 P11 isolation: a vendor route takes its vendor from the caller's grant only, never from the request.
  it('no /vendor/* route accepts a vendor or advertiser id in its path, query or body', () => {
    const named = (o: Operation & { parameters?: { name: string }[]; requestBody?: { content?: Record<string, { schema?: { properties?: Record<string, unknown> } }> } }) => [
      ...(o.parameters ?? []).map((p) => p.name),
      ...Object.values(o.requestBody?.content ?? {}).flatMap((c) => Object.keys(c.schema?.properties ?? {})),
    ];
    const leaks = ops.filter((o) => o.at.includes(' /vendor/') && named(o.op).some((n) => /^(vendorId|advertiserId)$/.test(n))).map((o) => o.at);
    expect(leaks).toEqual([]);
    expect(ops.filter((o) => o.at.includes(' /vendor/')).flatMap((o) => named(o.op)).length).toBeGreaterThan(50);
  });

  // D-79: onboarding master data (#17, #18) and applications are public on purpose (rate-limited per IP).
  const PUBLIC = ['health', ' /vendor/master/product-categories', ' /vendor/master/document-types', ' /vendor-applications'];
  it('only health and onboarding are public; every other route asks for a bearer token', () => {
    const open = ops.filter(({ op }) => (op.security ?? []).length === 0).map((o) => o.at);
    expect(open.filter((at) => !PUBLIC.some((p) => at.includes(p)))).toEqual([]);
  });
});
