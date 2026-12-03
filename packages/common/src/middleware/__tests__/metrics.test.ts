import { createConfig } from '../../config/index.js';
import { createLogger } from '../../logger/index.js';
import { type ServiceOptions, buildService } from '../../server/index.js';
import type { Cradle } from '@fastify/awilix';
import { createContainer } from 'awilix';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { Counter, Registry } from 'prom-client';
import { afterEach, describe, expect, it } from 'vitest';

const config = {
  NODE_ENV: 'test',
  APP_ENV: 'local',
  SERVICE_NAME: 'order-service',
  SERVICE_VERSION: '0.0.0',
  HOST: '127.0.0.1',
  PORT: 0,
  LOG_LEVEL: 'silent',
  SHUTDOWN_TIMEOUT_MS: 5_000,
} as const;

const routes: FastifyPluginAsync = async (app) => {
  app.get('/orders/:id', () => ({ ok: true }));
};

let app: FastifyInstance | undefined;
const build = async (overrides: Partial<ServiceOptions> = {}) => {
  app = await buildService({
    config,
    logger: createLogger({ service: 'order-service', level: 'silent', pretty: false }),
    container: createContainer<Cradle>({ strict: true }),
    routes,
    ...overrides,
  });
  return app;
};
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('metrics plugin', () => {
  it('counts requests by route pattern with the service label, never the raw path', async () => {
    const service = await build();
    await service.inject({ url: '/orders/0193a5f2?phone=9876543210' });
    await service.inject({ url: '/nope/123' });
    await service.inject({ url: '/health/live' });

    const res = await service.inject({ url: '/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.body).toContain(
      'http_requests_total{method="GET",route="/orders/:id",status_code="200",service="order-service"} 1',
    );
    expect(res.body).toContain(
      'http_requests_total{method="GET",route="unmatched",status_code="404",service="order-service"} 1',
    );
    expect(res.body).toMatch(
      /http_request_duration_seconds_count\{[^}]*route="\/orders\/:id",status_code="200"\} 1/,
    );
    expect(res.body).toContain('process_cpu_user_seconds_total');
    expect(res.body).not.toContain('/health');
    expect(res.body).not.toContain('9876543210');
  });

  it('hides /metrics from requests that came through a proxy', async () => {
    const service = await build();
    const viaProxy = await service.inject({
      url: '/metrics',
      headers: { 'x-forwarded-for': '203.0.113.9' },
    });
    expect(viaProxy.statusCode).toBe(404);
    expect(viaProxy.json()).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
    const forwarded = await service.inject({
      url: '/metrics',
      headers: { forwarded: 'for=1.2.3.4' },
    });
    expect(forwarded.statusCode).toBe(404);
  });

  it("serves the service's own registry and runs its collectors", async () => {
    const registry = new Registry();
    registry.setDefaultLabels({ service: 'order-service' });
    const jobs = new Counter({ name: 'jobs_total', help: 'jobs', registers: [registry] });
    let collected = 0;
    const service = await build({
      metrics: {
        registry,
        render: async () => {
          collected += 1;
          jobs.inc();
          return registry.metrics();
        },
      },
    });
    await service.inject({ url: '/orders/1' });
    const res = await service.inject({ url: '/metrics' });
    expect(collected).toBe(1);
    expect(res.body).toContain('jobs_total{service="order-service"} 1');
    expect(res.body).toContain('route="/orders/:id"');
  });

  it('with METRICS_TOKEN, only a scrape with that Bearer token reads metrics', async () => {
    const token = 'a'.repeat(40);
    const service = await build({ config: { ...config, METRICS_TOKEN: token } });
    const read = (authorization?: string) =>
      service.inject({
        url: '/metrics',
        ...(authorization === undefined ? {} : { headers: { authorization } }),
      });
    const none = await read();
    expect(none.statusCode).toBe(401);
    expect(none.json()).toMatchObject({ success: false, error: { code: 'UNAUTHORIZED' } });
    expect((await read(`Bearer ${'b'.repeat(40)}`)).statusCode).toBe(401);
    expect((await read(token)).statusCode).toBe(401);
    const ok = await read(`Bearer ${token}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('http_requests_total');
  });

  it('rejects a METRICS_TOKEN shorter than 32 characters and treats empty as unset', () => {
    const env = { SERVICE_NAME: 'order-service', PORT: '3007' };
    expect(() => createConfig(undefined, { env: { ...env, METRICS_TOKEN: 'short' } })).toThrow(
      /METRICS_TOKEN/,
    );
    expect(createConfig(undefined, { env: { ...env, METRICS_TOKEN: '' } }).METRICS_TOKEN).toBe(
      undefined,
    );
  });

  it('METRICS_ENABLED=false removes /metrics', async () => {
    const service = await build({ config: { ...config, METRICS_ENABLED: false } });
    expect((await service.inject({ url: '/metrics' })).statusCode).toBe(404);
  });
});
