import { randomUUID } from 'node:crypto';

import type { AuthUser } from '@farmx/common/types';
import { asValue } from 'awilix';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

import { UpstreamRefusal } from '../../src/adapters/internal-http.js';
import type { TitleFacts, VendorFacts } from '../../src/adapters/warehouse-client.js';
import { buildApp } from '../../src/app.js';

/**
 * vendor-service against REAL Postgres (Redis in memory, auth faked: the bearer token IS the user
 * id, warehouse-service faked):
 *   VENDOR_IT_DATABASE_URL=postgresql://farmx@127.0.0.1:5434/farmx npx vitest run tests/integration
 * Skipped when the variable is not set. Every test uses fresh vendor ids; never truncates.
 */
export const DB_URL = process.env.VENDOR_IT_DATABASE_URL;
export const SERVICE_TOKEN = 'it-service-token-'.padEnd(48, 'x');

/** Strings with TTL + NX: idempotency, KPI cache and rate limits. */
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
    this.store.set(key, { value: String(value), expiresAt: live ? entry.expiresAt : Number.MAX_SAFE_INTEGER });
    return value;
  }

  expire(key: string, seconds: number): Promise<number> {
    const entry = this.store.get(key);
    if (entry === undefined) return Promise.resolve(0);
    entry.expiresAt = Date.now() + seconds * 1000;
    return Promise.resolve(1);
  }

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

/** warehouse-service internal reads, from maps the tests fill. */
export class FakeWarehouse {
  readonly titles = new Map<string, TitleFacts>();
  readonly vendors = new Map<string, VendorFacts>();
  down = false;

  titleEvent(id: string): Promise<TitleFacts> {
    if (this.down) return Promise.reject(new Error('warehouse-service is unavailable; try again'));
    const t = this.titles.get(id);
    return t === undefined ? Promise.reject(new UpstreamRefusal(404, 'NOT_FOUND', 'Title event not found', undefined)) : Promise.resolve(t);
  }

  vendor(id: string): Promise<VendorFacts> {
    const v = this.vendors.get(id);
    return v === undefined ? Promise.reject(new UpstreamRefusal(404, 'NOT_FOUND', 'Vendor not found', undefined)) : Promise.resolve(v);
  }

  newVendor(): string {
    const id = randomUUID();
    this.vendors.set(id, { id, code: `V-${id.slice(0, 4)}`, name: 'Godavari Vet Supplies', gstin: '37AABCG1234F1Z5', status: 'ACTIVE' });
    return id;
  }

  /** A title event the fake serves (defaults: TRANSFER of 10 units at ₹100, GST 5 %). */
  title(vendorId: string, over: Partial<TitleFacts> = {}): TitleFacts {
    const id = randomUUID();
    const t: TitleFacts = {
      id,
      kind: 'TRANSFER',
      sourceType: 'ALLOCATION',
      sourceId: randomUUID(),
      vendorId,
      ownerType: 'SOR',
      warehouseId: randomUUID(),
      variantId: randomUUID(),
      batchId: randomUUID(),
      qty: 10,
      shipmentId: randomUUID(),
      orderId: randomUUID(),
      unitPricePaise: '10000',
      listPricePaise: null,
      ruleId: null,
      titleTrigger: 'FULFILMENT',
      reversesId: null,
      refNo: `SHP-${id.slice(0, 6)}`,
      occurredAt: new Date().toISOString(),
      sku: 'VAC-ND-1000',
      productName: 'ND vaccine 1000 doses',
      gstRate: '5.00',
      ...over,
    };
    this.titles.set(t.id, t);
    return t;
  }
}

const users = new Map<string, { user: AuthUser; permissions: string[]; vendors?: Record<string, string[]> }>();

export const staff = (...permissions: string[]): string => {
  const id = randomUUID();
  users.set(id, {
    user: { id, sessionId: 's', jti: 'j', userType: 'INTERNAL', roles: [], scope: 'full', expiresAt: 0 } as unknown as AuthUser,
    permissions,
  });
  return id;
};

/** A vendor portal user holding these permissions at one vendor (the vendor guard reads the grant). */
export const vendorMember = (vendorId: string, ...permissions: string[]): string => {
  const id = randomUUID();
  users.set(id, {
    user: { id, sessionId: 's', jti: 'j', userType: 'VENDOR', roles: [], scope: 'full', expiresAt: 0 } as unknown as AuthUser,
    permissions: [],
    vendors: { [vendorId]: permissions },
  });
  return id;
};

export const buildTestApp = async (fakes: Record<string, unknown> = {}): Promise<FastifyInstance> => {
  const app = await buildApp({
    NODE_ENV: 'test',
    LOG_LEVEL: process.env.VENDOR_IT_LOG ?? 'silent',
    DATABASE_URL: DB_URL,
    DB_POOL_SIZE: '12',
    INTERNAL_SERVICE_TOKEN: SERVICE_TOKEN,
  });
  app.diContainer.register({
    redis: asValue(new MemoryRedis() as never),
    accessClient: asValue({
      hasPermission: (userId: string, key: string) => Promise.resolve(users.get(userId)?.permissions.includes(key) ?? false),
      grants: (userId: string) => Promise.resolve({ permissions: users.get(userId)?.permissions ?? [], vendors: users.get(userId)?.vendors ?? {} }),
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

let keySeq = 0;
/** A fresh Idempotency-Key (money routes need one). */
export const key = (): string => `it-${Date.now().toString(36)}-${String(++keySeq)}`;

export const call = (
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  url: string,
  r: { user?: string; payload?: object; key?: string; headers?: Record<string, string> } = {},
) =>
  app.inject({
    method,
    url,
    headers: {
      ...(r.user === undefined ? {} : { authorization: `Bearer ${r.user}` }),
      'idempotency-key': r.key ?? key(),
      ...r.headers,
    },
    ...(r.payload === undefined ? {} : { payload: r.payload }),
  });

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed test reads
export const data = <T = Record<string, unknown>>(res: LightMyRequestResponse) => res.json<{ data: T }>().data;

export const reasonOf = (res: LightMyRequestResponse): string | undefined =>
  res.json<{ error?: { details?: { reason?: string } } }>().error?.details?.reason;
