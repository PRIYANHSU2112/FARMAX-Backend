import type { FastifyPluginCallback } from 'fastify';
import fp from 'fastify-plugin';

/** Requests at or above this are written to the log as slow. */
export const DEFAULT_SLOW_REQUEST_MS = 300;

export interface RequestTimingOptions {
  serviceName: string;
  slowMs?: number;
}

const plugin: FastifyPluginCallback<RequestTimingOptions> = (app, options, done) => {
  const slowMs = options.slowMs ?? DEFAULT_SLOW_REQUEST_MS;
  app.addHook('onSend', (_request, reply, payload, next) => {
    // Behind the gateway the header already holds the time of the service.
    const upstream = reply.getHeader('server-timing');
    const own = `${options.serviceName};dur=${reply.elapsedTime.toFixed(1)}`;
    void reply.header(
      'server-timing',
      typeof upstream === 'string' && upstream !== '' ? `${upstream}, ${own}` : own,
    );
    next(null, payload);
  });
  app.addHook('onResponse', (request, reply, next) => {
    const ms = Math.round(reply.elapsedTime);
    // One line per request. The route pattern, never the address: ids and search terms stay out
    // of the log. requestId and service come from the logger bindings.
    const hit = {
      route: request.routeOptions.url ?? 'unmatched',
      method: request.method,
      statusCode: reply.statusCode,
      ms,
    };
    if (ms >= slowMs) request.log.warn(hit, 'slow request');
    else request.log.info(hit, 'request completed');
    next();
  });
  done();
};

/** `Server-Timing` on every answer (visible in the browser) and one log line per request (warn when slow). */
export const requestTimingPlugin = fp(plugin, { name: '@farmx/request-timing' });
