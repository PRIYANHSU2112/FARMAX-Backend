import type { AuthUser } from '@farmx/common/types';
import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

const DB_URL = process.env.PRODUCT_IT_DATABASE_URL;
const staff = (id: string) =>
  ({
    id,
    sessionId: 's',
    jti: 'j',
    userType: 'INTERNAL',
    roles: [],
    scope: 'full',
    expiresAt: 4_102_444_800,
  }) as unknown as AuthUser;
const MANAGER = '01900000-0000-7000-8000-0000000000a1';
const VIEWER = '01900000-0000-7000-8000-0000000000a2';
const GRANTS: Record<string, string[]> = {
  [MANAGER]: ['catalogue.view', 'catalogue.manage'],
  [VIEWER]: ['catalogue.view'],
};

let app: FastifyInstance;
const as = (user: string, method: 'GET' | 'PUT', url: string, payload?: object, ifMatch?: number) =>
  app.inject({
    method,
    url,
    headers: {
      authorization: `Bearer ${user}`,
      ...(ifMatch === undefined ? {} : { 'if-match': `"${String(ifMatch)}"` }),
    },
    ...(payload === undefined ? {} : { payload }),
  });
interface Targets {
  skuTarget: number | null;
  brandTarget: number | null;
  version: number;
}
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- caller states the body type
const body = <T>(res: { body: string }) => (JSON.parse(res.body) as { data: T }).data;

describe.skipIf(DB_URL === undefined)('catalogue metrics against Postgres (D-76 #16, #22)', () => {
  let original: Targets;

  beforeAll(async () => {
    app = await buildApp({ NODE_ENV: 'test', LOG_LEVEL: 'silent', DATABASE_URL: DB_URL });
    app.diContainer.register({
      tokenVerifier: asValue((token: string) => Promise.resolve(staff(token))),
      accessClient: asValue({
        hasPermission: (user: string, key: string) =>
          Promise.resolve(GRANTS[user]?.includes(key) ?? false),
      } as never),
      cache: asValue({ getOrSet: (_k: string, _t: number, fn: () => unknown) => fn() } as never),
      redis: asValue({
        get: () => Promise.resolve(null),
        set: () => Promise.resolve('OK'),
        del: () => Promise.resolve(1),
      } as never),
    });
    await app.ready();
    original = body<Targets>(await as(MANAGER, 'GET', '/admin/catalog/metrics/targets'));
  });

  afterAll(async () => {
    const now = body<Targets>(await as(MANAGER, 'GET', '/admin/catalog/metrics/targets'));
    await as(
      MANAGER,
      'PUT',
      '/admin/catalog/metrics/targets',
      {
        skuTarget: original.skuTarget,
        brandTarget: original.brandTarget,
        reason: 'restore after test',
      },
      now.version,
    );
    await app.close();
  });

  it('metrics: counts from the live catalogue, targets attached; viewers read, never write', async () => {
    const res = await as(VIEWER, 'GET', '/admin/catalog/metrics?from=2026-11-11&to=2026-12-10');
    expect(res.statusCode).toBe(200);
    const m = body<{ metrics: { key: string; value: number | null }[] }>(res).metrics;
    const v = (k: string) => m.find((x) => x.key === k)?.value;
    const db = app.diContainer.resolve('db');
    const [live] = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM "products" p JOIN "product_variants" v ON v."productId" = p."id"
      WHERE p."status" = 'PUBLISHED' AND p."isActive" AND p."deletedAt" IS NULL
        AND v."isActive" AND v."deletedAt" IS NULL`;
    expect(v('activeSkus')).toBe(live?.n);
    expect(typeof v('approvals')).toBe('number');
    expect((await as(VIEWER, 'GET', '/admin/catalog/metrics/targets')).statusCode).toBe(403);
    const put = await as(VIEWER, 'PUT', '/admin/catalog/metrics/targets', {
      skuTarget: 1,
      brandTarget: 1,
      reason: 'viewer tries a write',
    });
    expect(put.statusCode).toBe(403);
  });

  it('targets: two PUTs on the same version → one 200, one 409; audited; shown at once', async () => {
    const v = original.version;
    const results = await Promise.all(
      [1500, 1600].map((skuTarget) =>
        as(
          MANAGER,
          'PUT',
          '/admin/catalog/metrics/targets',
          { skuTarget, brandTarget: 90, reason: 'race test for targets' },
          v,
        ),
      ),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const won = body<Targets>(results.find((r) => r.statusCode === 200)!);
    expect(won.version).toBe(v + 1);
    const lost = results.find((r) => r.statusCode === 409)!;
    expect(lost.json<{ error: { details: { reason: string } } }>().error.details.reason).toBe(
      'VERSION_CONFLICT',
    );
    const audit = await app.diContainer.resolve('db').productAuditLog.findFirst({
      where: { action: 'product.metrics_targets' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit?.after).toEqual({ skuTarget: won.skuTarget, brandTarget: 90 });
    const metrics = await as(VIEWER, 'GET', '/admin/catalog/metrics?from=2026-11-11&to=2026-12-10');
    const sku = body<{ metrics: { key: string; target?: number }[] }>(metrics).metrics.find(
      (x) => x.key === 'activeSkus',
    );
    expect(sku?.target).toBe(won.skuTarget);
    const bad = await as(MANAGER, 'PUT', '/admin/catalog/metrics/targets', {
      skuTarget: -1,
      brandTarget: null,
      reason: 'negative target',
    });
    expect(bad.statusCode).toBe(422);
  });
});
