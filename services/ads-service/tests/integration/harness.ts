import { createHmac, randomUUID } from 'node:crypto';

import type { AuthUser } from '@farmx/common/types';
import { asValue } from 'awilix';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

import { buildApp } from '../../src/app.js';

/**
 * ads-service against REAL Postgres (Redis is in memory, auth is faked: the bearer token IS the
 * user id):
 *   ADS_IT_DATABASE_URL=postgresql://farmx@127.0.0.1:5434/farmx npx vitest run tests/integration
 * Skipped when the variable is not set. Uses its own rows; never truncates.
 */
export const DB_URL = process.env.ADS_IT_DATABASE_URL;
/** The service token media-service signs ad_creative receipts with (test value). */
export const SERVICE_TOKEN = 'it-service-token-'.padEnd(48, 'x');

/** A media-service ad_creative receipt, signed like media-service does. */
export const adReceipt = (
  uploaderId: string,
  file: {
    width: number;
    height: number;
    size?: number;
    kind?: 'image' | 'video';
    durationSeconds?: number;
  },
): string => {
  const body = Buffer.from(
    JSON.stringify({
      purpose: 'ad_creative',
      key: `farmx/${randomUUID()}-t.webp`,
      url: `https://cdn.test/${randomUUID()}.webp`,
      uploaderId,
      kind: file.kind ?? 'image',
      size: file.size ?? 200_000,
      width: file.width,
      height: file.height,
      ...(file.durationSeconds === undefined ? {} : { durationSeconds: file.durationSeconds }),
      sha256: 'a'.repeat(64),
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
  ).toString('base64url');
  return `${body}.${createHmac('sha256', SERVICE_TOKEN).update(body).digest('base64url')}`;
};

/** Strings with TTL + NX: what idempotency and the rate-card cache use. Rate limits "fail open". */
class MemoryRedis {
  private readonly store = new Map<string, { value: string; expiresAt: number }>();

  get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (entry === undefined || entry.expiresAt <= Date.now()) return Promise.resolve(null);
    return Promise.resolve(entry.value);
  }

  mget(...keys: (string | string[])[]): Promise<(string | null)[]> {
    return Promise.all(keys.flat().map((key) => this.get(key)));
  }

  async incr(key: string): Promise<number> {
    const entry = this.store.get(key);
    const live = entry !== undefined && entry.expiresAt > Date.now();
    const value = (live ? Number(entry.value) : 0) + 1;
    this.store.set(key, {
      value: String(value),
      expiresAt: live ? entry.expiresAt : Number.MAX_SAFE_INTEGER,
    });
    return value;
  }

  expire(key: string, seconds: number): Promise<number> {
    const entry = this.store.get(key);
    if (entry === undefined) return Promise.resolve(0);
    entry.expiresAt = Date.now() + seconds * 1000;
    return Promise.resolve(1);
  }

  /** ioredis-like pipeline: queued calls, exec → [error, result][]. */
  pipeline() {
    const ops: (() => Promise<unknown>)[] = [];
    const p = {
      set: (key: string, value: string, ...args: (string | number)[]) => {
        ops.push(() => this.set(key, value, ...args));
        return p;
      },
      incr: (key: string) => {
        ops.push(() => this.incr(key));
        return p;
      },
      expire: (key: string, seconds: number) => {
        ops.push(() => this.expire(key, seconds));
        return p;
      },
      exec: async () => {
        const out: [null, unknown][] = [];
        for (const op of ops) out.push([null, await op()]);
        return out;
      },
    };
    return p;
  }

  async set(key: string, value: string, ...args: (string | number)[]): Promise<'OK' | null> {
    if (args.includes('NX') && (await this.get(key)) !== null) return null;
    const ex = args.indexOf('EX');
    const ttl = ex >= 0 ? Number(args[ex + 1]) * 1000 : Number.MAX_SAFE_INTEGER;
    this.store.set(key, { value, expiresAt: Date.now() + ttl });
    return 'OK';
  }

  del(...keys: string[]): Promise<number> {
    return Promise.resolve(keys.filter((key) => this.store.delete(key)).length);
  }

  eval(): Promise<never> {
    return Promise.reject(new Error('not in the test Redis'));
  }

  quit(): Promise<'OK'> {
    return Promise.resolve('OK');
  }
}

const users = new Map<
  string,
  { user: AuthUser; permissions: string[]; vendors: Record<string, string[]> }
>();

const register = (
  userType: 'INTERNAL' | 'VENDOR' | 'CUSTOMER',
  permissions: string[],
  vendors: Record<string, string[]> = {},
  roles: string[] = [],
): string => {
  const id = randomUUID();
  users.set(id, {
    user: {
      id,
      sessionId: 's',
      jti: 'j',
      userType,
      roles,
      scope: 'full',
      expiresAt: 0,
    } as unknown as AuthUser,
    permissions,
    vendors,
  });
  return id;
};
export const staff = (...permissions: string[]): string => register('INTERNAL', permissions);
/** Staff whose token carries `super_admin` (exempt from maker ≠ checker). */
export const superAdminStaff = (...permissions: string[]): string =>
  register('INTERNAL', permissions, {}, ['super_admin']);
/** A farmer (CUSTOMER) user. */
export const customerUser = (): string => register('CUSTOMER', []);
/** A vendor user; `vendors` = advertiser id → vendor_ads keys of its VENDOR-scoped role. */
export const vendorUser = (vendors: Record<string, string[]> = {}): string =>
  register('VENDOR', [], vendors);

/** `fakes` replace cradle entries (farm / product / payment clients) after the build. */
export const buildTestApp = async (
  fakes: Record<string, unknown> = {},
): Promise<FastifyInstance> => {
  const app = await buildApp({
    NODE_ENV: 'test',
    LOG_LEVEL: process.env.ADS_IT_LOG ?? 'silent',
    DATABASE_URL: DB_URL,
    DB_POOL_SIZE: '12',
    INTERNAL_SERVICE_TOKEN: SERVICE_TOKEN,
  });
  app.diContainer.register({
    redis: asValue(new MemoryRedis() as never),
    accessClient: asValue({
      hasPermission: (userId: string, key: string) =>
        Promise.resolve(users.get(userId)?.permissions.includes(key) ?? false),
      grants: (userId: string) =>
        Promise.resolve({
          permissions: users.get(userId)?.permissions ?? [],
          vendors: users.get(userId)?.vendors ?? {},
        }),
    } as never),
    tokenVerifier: asValue((token: string) => {
      const u = users.get(token);
      return u === undefined ? Promise.reject(new Error('bad token')) : Promise.resolve(u.user);
    }),
    ...Object.fromEntries(Object.entries(fakes).map(([k, v]) => [k, asValue(v as never)])),
  });
  await app.ready();
  return app;
};

export const call = (
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  r: { user?: string; payload?: object; key?: string; advertiser?: string } = {},
) =>
  app.inject({
    method,
    url,
    headers: {
      ...(r.user === undefined ? {} : { authorization: `Bearer ${r.user}` }),
      ...(r.key === undefined ? {} : { 'idempotency-key': r.key }),
      ...(r.advertiser === undefined ? {} : { 'x-advertiser-id': r.advertiser }),
    },
    ...(r.payload === undefined ? {} : { payload: r.payload }),
  });

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed test reads
export const data = <T = Record<string, unknown>>(res: LightMyRequestResponse) =>
  res.json<{ data: T }>().data;

export const reasonOf = (res: LightMyRequestResponse): string | undefined =>
  res.json<{ error?: { details?: { reason?: string } } }>().error?.details?.reason;
