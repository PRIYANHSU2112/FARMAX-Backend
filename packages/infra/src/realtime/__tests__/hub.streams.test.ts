import { randomUUID } from 'node:crypto';

import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createCacheClient } from '../../redis/create-redis.js';
import { RealtimeHub } from '../hub.js';
import type { RealtimeConnection } from '../connection.js';

/**
 * `streams` transport against a REAL Redis (skipped unless REDIS_IT_URL is set, e.g.
 * redis://127.0.0.1:6379/9): the blocking reader must outlive the cache client's 2 s command timeout,
 * so an idle replica reads without errors and still delivers at once.
 */
const URL = process.env.REDIS_IT_URL;

describe.skipIf(URL === undefined)('realtime hub: Redis Streams (real Redis)', () => {
  const channel = `it:rt:${randomUUID()}`;
  const warnings: unknown[] = [];
  const logger = { warn: (...a: unknown[]) => warnings.push(a), child: () => undefined } as never;
  let redis: Redis;
  let a: RealtimeHub;
  let b: RealtimeHub;
  const got: { event: string; data: unknown }[] = [];
  const conn = {
    id: 'x',
    hasTag: () => true,
    push: (event: string, data: unknown) => got.push({ event, data }),
    close: () => undefined,
  } as unknown as RealtimeConnection;

  beforeAll(async () => {
    redis = createCacheClient(URL ?? '');
    const make = () =>
      new RealtimeHub({ redis: () => redis, channel, logger, transport: 'streams' });
    a = make();
    b = make();
    await Promise.all([a.ready(), b.ready()]);
    b.add(conn, 'user:u1');
  });
  afterAll(async () => {
    await a.close();
    await b.close();
    await redis.del(channel);
    await redis.quit();
  });

  it('an idle reader (longer than the 2 s command timeout) raises no error and then delivers at once', async () => {
    await new Promise((r) => setTimeout(r, 6500)); // > 2 s timeout and > one 5 s BLOCK round
    expect(warnings).toEqual([]);
    const started = Date.now();
    await a.deliver('user:u1', 'message.new', { seq: 1 });
    while (got.length === 0 && Date.now() - started < 3000)
      await new Promise((r) => setTimeout(r, 5));
    expect(got).toEqual([{ event: 'message.new', data: { seq: 1 } }]);
    expect(Date.now() - started).toBeLessThan(500);
  }, 20_000);

  it('a burst arrives complete and in order on every replica', async () => {
    got.length = 0;
    for (let i = 0; i < 50; i += 1) await a.deliver('user:u1', 'message.new', { seq: i });
    const started = Date.now();
    while (got.length < 50 && Date.now() - started < 3000)
      await new Promise((r) => setTimeout(r, 5));
    expect(got.map((g) => (g.data as { seq: number }).seq)).toEqual(
      Array.from({ length: 50 }, (_, i) => i),
    );
    expect(warnings).toEqual([]);
  });
});
