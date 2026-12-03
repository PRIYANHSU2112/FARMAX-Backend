import { NotFoundError } from '../errors/index.js';
import type { FastifyPluginCallback } from 'fastify';
import fp from 'fastify-plugin';
import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/** A service's own metrics (e.g. queue gauges) that `/metrics` serves together with the HTTP ones. */
export interface MetricsSource {
  /** Already has the `service` default label and the default Node.js metrics. */
  registry: Registry;
  /** Runs the scrape collectors, then returns the Prometheus text. */
  render(): Promise<string>;
}

export interface MetricsOptions {
  serviceName: string;
  source?: MetricsSource;
}

const UNCOUNTED = new Set(['/metrics', '/health/live', '/health/ready']);

const newRegistry = (service: string): Registry => {
  const registry = new Registry();
  registry.setDefaultLabels({ service });
  collectDefaultMetrics({ register: registry });
  return registry;
};

const plugin: FastifyPluginCallback<MetricsOptions> = (app, options, done) => {
  const { source } = options;
  const registry = source?.registry ?? newRegistry(options.serviceName);
  const labelNames = ['method', 'route', 'status_code'] as const;
  const requests = new Counter({
    name: 'http_requests_total',
    help: 'HTTP requests answered, by route pattern',
    labelNames,
    registers: [registry],
  });
  const duration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request duration, by route pattern',
    labelNames,
    buckets: [0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2, 5],
    registers: [registry],
  });

  app.addHook('onResponse', (request, reply, next) => {
    // The route pattern, never the address: ids and search terms stay out of the labels.
    const route = request.routeOptions.url ?? 'unmatched';
    if (!UNCOUNTED.has(route)) {
      const labels = { method: request.method, route, status_code: String(reply.statusCode) };
      requests.inc(labels);
      duration.observe(labels, reply.elapsedTime / 1000);
    }
    next();
  });

  app.get('/metrics', { schema: { hide: true }, logLevel: 'warn' }, async (request, reply) => {
    // shortcut: only blocks requests that came through a proxy (Traefik, nginx); a direct hit on
    // an open host port still reads metrics — add a scrape token if such a port is public.
    if (request.headers['x-forwarded-for'] !== undefined || request.headers.forwarded !== undefined)
      throw new NotFoundError('Route');
    const body = source ? await source.render() : await registry.metrics();
    return reply.header('content-type', registry.contentType).send(body);
  });
  done();
};

/**
 * Prometheus `/metrics` on the service port (never routed by the gateway): request count and
 * duration per route pattern, default Node.js metrics, plus the service's own `source` metrics.
 */
export const metricsPlugin = fp(plugin, { name: '@farmx/metrics' });
