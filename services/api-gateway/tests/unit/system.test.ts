import { createLogger } from '@farmx/common/logger';
import { buildService } from '@farmx/common/server';
import type { Cradle } from '@fastify/awilix';
import { createContainer } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import type { ServiceUrls } from '../../src/config/services.js';
import {
  SystemMetrics,
  SystemOverview,
  TopApis,
  createSystemModule,
} from '../../src/features/system/index.js';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const ROLES: Record<string, { roleKey: string; scopeType: string }[]> = {
  'Bearer super': [{ roleKey: 'super_admin', scopeType: 'GLOBAL' }],
  'Bearer scoped': [{ roleKey: 'super_admin', scopeType: 'WAREHOUSE' }],
  'Bearer staff': [{ roleKey: 'warehouse_manager', scopeType: 'GLOBAL' }],
};

const vector = (rows: [Record<string, string>, string][]) =>
  json(200, {
    status: 'success',
    data: { resultType: 'vector', result: rows.map(([metric, v]) => ({ metric, value: [1, v] })) },
  });
const ORDERS = { service: 'order-service', method: 'GET', route: '/admin/orders' };
const VERIFY = { service: 'payment-service', method: 'POST', route: '/payments/verify' };
const SEARCH = { service: 'search-service', method: 'GET', route: '/search' };

/** Prometheus at http://prom: answers each of the 4 fixed Top APIs queries. */
const prometheus = (url: string) => {
  const q = new URL(url).searchParams.get('query') ?? '';
  if (q.includes('histogram_quantile'))
    return vector([
      [SEARCH, '0.08'],
      [ORDERS, '0.4125'],
      [VERIFY, 'NaN'],
    ]);
  if (q.includes('_count'))
    return vector([
      [ORDERS, '380.4'],
      [SEARCH, '1200'],
    ]);
  if (q.includes('status_code=~"5.."')) return vector([[VERIFY, '7']]);
  return vector([
    [VERIFY, '300'],
    [ORDERS, '1500'],
  ]);
};

/** auth is healthy, order has Redis down, search does not answer. */
const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
  const url = input.toString();
  if (url.startsWith('http://prom/')) return prometheus(url);
  if (url === 'http://auth/me') {
    const token = new Headers(init?.headers).get('authorization') ?? '';
    if (token === 'Bearer down') throw new TypeError('fetch failed');
    const roles = ROLES[token];
    return roles ? json(200, { success: true, data: { roles } }) : json(401, { success: false });
  }
  if (url.startsWith('http://search/')) throw new TypeError('fetch failed');
  if (url.endsWith('/health/live')) return json(200, { status: 'ok' });
  if (url === 'http://auth/health/ready')
    return json(200, { status: 'ok', checks: { postgres: 'up', redis: 'up' } });
  return json(503, {
    status: 'degraded',
    checks: { postgres: 'up', redis: 'down', db: 'password authentication failed for farmx' },
  });
}) as typeof fetch;

const config = {
  AUTH_SERVICE_URL: 'http://auth',
  ORDER_SERVICE_URL: 'http://order',
  SEARCH_SERVICE_URL: 'http://search',
} as unknown as ServiceUrls;

let app: FastifyInstance | undefined;
const build = async (extra: { PROMETHEUS_URL?: string } = {}) => {
  app = await buildService({
    config: {
      NODE_ENV: 'test',
      APP_ENV: 'local',
      SERVICE_NAME: 'api-gateway',
      SERVICE_VERSION: '0.0.0',
      HOST: '127.0.0.1',
      PORT: 0,
      LOG_LEVEL: 'silent',
      SHUTDOWN_TIMEOUT_MS: 5_000,
    },
    logger: createLogger({ service: 'api-gateway', level: 'silent', pretty: false }),
    container: createContainer<Cradle>({ strict: true }),
    modules: [createSystemModule({ ...config, ...extra }, { fetch: fakeFetch })],
  });
  return app;
};
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const overview = (authorization?: string) =>
  app!.inject({
    url: '/v1/admin/system/overview',
    ...(authorization === undefined ? {} : { headers: { authorization } }),
  });

describe('GET /v1/admin/system/overview', () => {
  it('is for a GLOBAL Super Admin only, checked by auth-service', async () => {
    await build();
    expect((await overview()).statusCode).toBe(401);
    expect((await overview('Bearer expired')).statusCode).toBe(401);
    expect((await overview('Bearer staff')).statusCode).toBe(403);
    expect((await overview('Bearer scoped')).statusCode).toBe(403);
    const down = await overview('Bearer down');
    expect(down.statusCode).toBe(503);
    expect(down.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
  });

  it('reports up / degraded / down per service, status only, and rolls up infra', async () => {
    await build();
    const res = await overview('Bearer super');
    expect(res.statusCode).toBe(200);
    const { data } = res.json<{ data: Record<string, unknown> }>();
    expect(data.summary).toEqual({ total: 4, up: 2, degraded: 1, down: 1 });
    expect(data.services).toEqual([
      expect.objectContaining({ name: 'api-gateway', status: 'up' }),
      expect.objectContaining({
        name: 'auth-service',
        status: 'up',
        live: true,
        ready: true,
        checks: { postgres: 'up', redis: 'up' },
      }),
      expect.objectContaining({
        name: 'order-service',
        status: 'degraded',
        live: true,
        ready: false,
        // Unknown values never pass through: only 'up' / 'down'.
        checks: { postgres: 'up', redis: 'down', db: 'down' },
      }),
      expect.objectContaining({ name: 'search-service', status: 'down', live: false, checks: {} }),
    ]);
    expect(data.infra).toEqual({
      postgres: 'up',
      redis: 'degraded',
      opensearch: 'unknown',
      rabbitmq: 'unknown',
    });
    expect(res.body).not.toContain('password');
  });
});

describe('GET /v1/admin/system/top-apis', () => {
  const topApis = (authorization: string) =>
    app!.inject({ url: '/v1/admin/system/top-apis', headers: { authorization } });

  it('ranks the slowest routes and the routes with most 5xx, per service', async () => {
    await build({ PROMETHEUS_URL: 'http://prom' });
    expect((await topApis('Bearer staff')).statusCode).toBe(403);
    const res = await topApis('Bearer super');
    expect(res.statusCode).toBe(200);
    const { data } = res.json<{ data: Record<string, unknown> }>();
    expect(data).toMatchObject({
      available: true,
      // NaN (no traffic) is dropped; seconds → ms; sorted slowest first.
      slowest: [
        { ...ORDERS, p95Ms: 413, calls: 380 },
        { ...SEARCH, p95Ms: 80, calls: 1200 },
      ],
      errors: [{ ...VERIFY, errors: 7, errorRatePct: 2.3 }],
    });
  });

  it('is "not available" (empty, still 200) without Prometheus', async () => {
    await build();
    const res = await topApis('Bearer super');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ data: { available: false, slowest: [], errors: [] } });
  });
});

describe('TopApis', () => {
  it('reports "not available" when Prometheus fails, never an error', async () => {
    const down = new TopApis({
      prometheusUrl: 'http://prom',
      fetch: () => Promise.resolve(json(503, {})),
    });
    expect(await down.get()).toMatchObject({ available: false, slowest: [], errors: [] });
  });

  it('only sends its own fixed queries (no caller input)', async () => {
    const seen: string[] = [];
    const service = new TopApis({
      prometheusUrl: 'http://prom',
      fetch: ((input: string | URL) => {
        seen.push(new URL(input.toString()).searchParams.get('query') ?? '');
        return Promise.resolve(prometheus(input.toString()));
      }) as typeof fetch,
    });
    await Promise.all([service.get(), service.get()]);
    expect(seen).toHaveLength(4); // 4 queries, once for both callers
    expect(seen.every((q) => q.includes('service!="api-gateway"'))).toBe(true);
  });
});

describe('SystemOverview', () => {
  it('shares one probe round between concurrent callers and reuses it for the TTL', async () => {
    let calls = 0;
    const counting = ((input: string | URL, init?: RequestInit) => {
      calls += 1;
      return fakeFetch(input, init);
    }) as typeof fetch;
    const service = new SystemOverview({
      targets: [{ name: 'auth-service', url: 'http://auth' }],
      fetch: counting,
      ttlMs: 60_000,
    });
    const [a, b] = await Promise.all([service.get(), service.get()]);
    await service.get();
    expect(a).toBe(b);
    expect(calls).toBe(2); // live + ready, once
  });

  it('probes RabbitMQ by TCP without returning its credentials', async () => {
    const probed: string[] = [];
    const service = new SystemOverview({
      targets: [],
      rabbitmqUrl: 'amqp://farmx:secret@rabbitmq:5672',
      tcpProbe: async (host, port) => {
        probed.push(`${host}:${String(port)}`);
        return false;
      },
    });
    const data = await service.get();
    expect(probed).toEqual(['rabbitmq:5672']);
    expect(data.infra.rabbitmq).toBe('down');
    expect(JSON.stringify(data)).not.toContain('secret');
  });
});

describe('SystemMetrics', () => {
  // 1h range, 60 s step: end = 999999960 (rounded down), start = end - 3600, 61 points.
  const NOW = 1_000_000_000_000;
  const END = 999_999_960;
  const START = END - 3_600;
  const points = (value: (i: number) => string | undefined) =>
    Array.from({ length: 61 }, (_, i) => [START + i * 60, value(i)] as const).filter(
      (pair): pair is readonly [number, string] => pair[1] !== undefined,
    );
  const matrix = (rows: [Record<string, string>, (i: number) => string | undefined][]) =>
    json(200, {
      status: 'success',
      data: {
        resultType: 'matrix',
        result: rows.map(([metric, value]) => ({ metric, values: points(value) })),
      },
    });
  const vector = (rows: [Record<string, string>, string][]) =>
    json(200, {
      status: 'success',
      data: {
        resultType: 'vector',
        result: rows.map(([metric, v]) => ({ metric, value: [END, v] })),
      },
    });

  /** gateway always up; order down from point 30 (gap at 5); auth up with one NaN at 10. */
  const calls: URL[] = [];
  const prom = ((input: string | URL) => {
    const url = new URL(input.toString());
    calls.push(url);
    const q = url.searchParams.get('query') ?? '';
    if (q.includes('avg_over_time'))
      return Promise.resolve(
        matrix([
          [{ service: 'order-service' }, (i) => (i === 5 ? undefined : i < 30 ? '1' : '0')],
          [{ service: 'api-gateway' }, () => '1'],
          [{ service: 'auth-service' }, (i) => (i === 10 ? 'NaN' : '1')],
        ]),
      );
    if (q.includes('label_replace'))
      return Promise.resolve(
        matrix([
          [{ class: '2xx' }, () => '2'],
          [{ class: '3xx' }, () => '1'],
          [{ class: '4xx' }, () => '0.5'],
          [{ class: '5xx' }, () => '0.5'],
        ]),
      );
    if (q.includes('histogram_quantile')) return Promise.resolve(matrix([[{}, () => '0.1234']]));
    if (q.includes('wait|prioritized')) return Promise.resolve(matrix([[{}, () => '5']]));
    if (q.includes(':failed')) return Promise.resolve(matrix([[{}, () => '2']]));
    if (q.includes('process_resident'))
      return Promise.resolve(
        vector([
          [{ service: 'api-gateway' }, '52428800'],
          [{ service: 'order-service' }, '104857600'],
        ]),
      );
    return Promise.resolve(
      vector([[{ container_label_com_docker_compose_service: 'order-service' }, '3']]),
    );
  }) as typeof fetch;

  it('aligns every series to one time axis and derives up count, uptime and error %', async () => {
    calls.length = 0;
    const data = await new SystemMetrics({
      prometheusUrl: 'http://prom',
      fetch: prom,
      now: () => NOW,
    }).get('1h');
    expect(data.available).toBe(true);
    expect(data.stepSeconds).toBe(60);
    expect(data.timestamps).toHaveLength(61);
    expect([data.timestamps[0], data.timestamps.at(-1)]).toEqual([START, END]);
    expect(data.timeline.map((t) => t.service)).toEqual([
      'api-gateway',
      'auth-service',
      'order-service',
    ]);
    const order = data.timeline[2]!;
    expect(order.points[5]).toBeNull(); // gap stays a gap
    expect(order.uptimePct).toBe(48.33); // 29 of 60 known points up
    expect(data.timeline[1]!.points[10]).toBeNull(); // NaN dropped
    expect(data.services).toMatchObject({ total: 3 });
    expect([data.services.up[0], data.services.up[10], data.services.up[40]]).toEqual([3, 2, 2]);
    expect(data.traffic.success[0]).toBe(3); // 2xx + 3xx
    expect(data.errorRatePct[0]).toBe(12.5); // 0.5 of 4 req/s
    expect(data.latencyP95Ms[0]).toBe(123);
    expect([data.queues.waiting[0], data.queues.failed[0]]).toEqual([5, 2]);
    expect(data.memory).toEqual([
      { service: 'order-service', mb: 100 },
      { service: 'api-gateway', mb: 50 },
    ]);
    expect(data.restarts).toEqual([{ container: 'order-service', restarts: 3 }]);
    const range = calls.find((u) => u.pathname.endsWith('/query_range'))!;
    expect(Object.fromEntries(range.searchParams)).toMatchObject({
      start: String(START),
      end: String(END),
      step: '60',
    });
  });

  it('sends 7 fixed queries once per range, cached per range', async () => {
    calls.length = 0;
    const metrics = new SystemMetrics({
      prometheusUrl: 'http://prom',
      fetch: prom,
      now: () => NOW,
    });
    await Promise.all([metrics.get('1h'), metrics.get('1h')]);
    expect(calls).toHaveLength(7);
    await metrics.get('6h');
    expect(calls).toHaveLength(14);
    expect(
      calls
        .slice(7)
        .find((u) => u.pathname.endsWith('/query_range'))
        ?.searchParams.get('step'),
    ).toBe('300');
  });

  it('is "not available" without Prometheus or when it fails', async () => {
    expect(await new SystemMetrics({}).get('24h')).toMatchObject({
      available: false,
      timeline: [],
    });
    const down = new SystemMetrics({
      prometheusUrl: 'http://prom',
      fetch: () => Promise.resolve(json(503, {})),
    });
    expect(await down.get('7d')).toMatchObject({
      available: false,
      range: '7d',
      stepSeconds: 7_200,
    });
  });
});

describe('GET /v1/admin/system/metrics', () => {
  const metrics = (query: string, authorization = 'Bearer super') =>
    app!.inject({ url: `/v1/admin/system/metrics${query}`, headers: { authorization } });

  it('accepts only the 4 ranges, for a GLOBAL Super Admin', async () => {
    await build();
    expect((await metrics('?range=2d')).statusCode).toBe(422);
    expect((await metrics('?range=1h', 'Bearer staff')).statusCode).toBe(403);
    const res = await metrics('');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ data: { available: false, range: '1h', stepSeconds: 60 } });
  });
});
