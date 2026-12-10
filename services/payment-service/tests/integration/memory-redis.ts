/**
 * The few redis-cache commands the mock gateway and idempotency use (strings with TTL / NX, lists,
 * MULTI). Lets a DB test run without a Redis server: `buildTestApp({ redis: new MemoryRedis() })`.
 * Rate limits use EVAL, which fails here, so they fail open (as in production on a Redis outage).
 */
export class MemoryRedis {
  private readonly strings = new Map<string, { value: string; expiresAt: number }>();
  private readonly lists = new Map<string, string[]>();

  get(key: string): Promise<string | null> {
    const e = this.strings.get(key);
    return Promise.resolve(e === undefined || e.expiresAt <= Date.now() ? null : e.value);
  }

  async set(key: string, value: string, ...args: (string | number)[]): Promise<'OK' | null> {
    if (args.includes('NX') && (await this.get(key)) !== null) return null;
    const ex = args.indexOf('EX');
    const ttl = ex >= 0 ? Number(args[ex + 1]) * 1000 : Number.MAX_SAFE_INTEGER;
    this.strings.set(key, { value, expiresAt: Date.now() + ttl });
    return 'OK';
  }

  del(...keys: string[]): Promise<number> {
    return Promise.resolve(
      keys.filter((k) => this.strings.delete(k) || this.lists.delete(k)).length,
    );
  }

  rpush(key: string, ...values: string[]): Promise<number> {
    const list = this.lists.get(key) ?? [];
    list.push(...values);
    this.lists.set(key, list);
    return Promise.resolve(list.length);
  }

  lrange(key: string, start: number, stop: number): Promise<string[]> {
    const list = this.lists.get(key) ?? [];
    return Promise.resolve(list.slice(start, stop === -1 ? undefined : stop + 1));
  }

  expire(): Promise<number> {
    return Promise.resolve(1);
  }

  multi() {
    const steps: (() => Promise<unknown>)[] = [];
    const chain = {
      set: (...a: Parameters<MemoryRedis['set']>) => (steps.push(() => this.set(...a)), chain),
      rpush: (...a: Parameters<MemoryRedis['rpush']>) => (
        steps.push(() => this.rpush(...a)),
        chain
      ),
      expire: () => (steps.push(() => this.expire()), chain),
      exec: async () => {
        const out: [null, unknown][] = [];
        for (const step of steps) out.push([null, await step()]);
        return out;
      },
    };
    return chain;
  }

  eval(): Promise<never> {
    return Promise.reject(new Error('EVAL is not in the test Redis'));
  }

  quit(): Promise<'OK'> {
    return Promise.resolve('OK');
  }
}
