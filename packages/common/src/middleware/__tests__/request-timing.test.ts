import Fastify from 'fastify';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';

import { requestTimingPlugin } from '../request-timing.js';

async function build(slowMs: number) {
  const lines: Record<string, unknown>[] = [];
  const logger = pino(
    { level: 'warn' },
    { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) },
  );
  const app = Fastify({ loggerInstance: logger });
  await app.register(requestTimingPlugin, { serviceName: 'order-service', slowMs });
  app.get('/orders/:id', () => ({ ok: true }));
  app.get('/proxied', (_request, reply) => {
    void reply.header('server-timing', 'farm-service;dur=12.0');
    return { ok: true };
  });
  return { app, lines };
}

describe('request timing', () => {
  it('tells the time of the service in Server-Timing', async () => {
    const { app, lines } = await build(60_000);
    const res = await app.inject({ url: '/orders/1' });
    expect(res.headers['server-timing']).toMatch(/^order-service;dur=\d+\.\d$/);
    expect(lines).toEqual([]);
  });
  it('keeps the time an upstream has sent', async () => {
    const { app } = await build(60_000);
    const res = await app.inject({ url: '/proxied' });
    expect(res.headers['server-timing']).toMatch(
      /^farm-service;dur=12\.0, order-service;dur=\d+\.\d$/,
    );
  });
  it('logs slow requests by route, without ids', async () => {
    const { app, lines } = await build(0);
    await app.inject({ url: '/orders/0193a5f2?phone=9876543210' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      msg: 'slow request',
      route: '/orders/:id',
      method: 'GET',
      statusCode: 200,
    });
    expect(JSON.stringify(lines[0])).not.toContain('9876543210');
  });
});
