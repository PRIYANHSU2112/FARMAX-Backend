import { randomUUID } from 'node:crypto';

import { ConflictError, ServiceUnavailableError } from '@farmx/common/errors';
import type { AuthUser } from '@farmx/common/types';
import { asValue } from 'awilix';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

import type { UserContact } from '../../src/adapters/auth-client.js';
import type { Grants } from '../../src/adapters/auth.js';
import type { FarmView } from '../../src/adapters/farm-client.js';
import type { OrderView } from '../../src/adapters/order-client.js';
import type { ClinicalFacts } from '../../src/adapters/product-client.js';
import { CHECKOUT_NS, uuidv5 } from '../../src/adapters/uuid.js';
import { buildApp } from '../../src/app.js';

/**
 * Integration tests against a REAL Postgres with the migrations applied (throwaway local DB,
 * never Neon):
 *   VET_IT_DATABASE_URL=postgresql://farmx:farmx@127.0.0.1:5433/farmx_vettest \
 *     pnpm --filter @farmx/vet-service test
 * Skipped when the variable is not set. Redis is an in-memory stub; the bearer token IS the user
 * id; farm-service, auth contacts and media-service are stubs.
 */
export const DB_URL = process.env.VET_IT_DATABASE_URL;
const INTERNAL_TOKEN = 'it-internal-token-0123456789abcdef0123456789';

const users = new Map<string, { user: AuthUser; grants: Grants }>();
/** auth-service contacts the stub answers (every registered user gets one). */
export const contacts = new Map<string, UserContact>();

const register = (userType: string, grants: Grants, phoneVerified = true): string => {
  const id = randomUUID();
  users.set(id, {
    user: {
      id,
      sessionId: 's',
      jti: 'j',
      userType,
      roles: [],
      scope: 'full',
      expiresAt: 0,
    } as unknown as AuthUser,
    grants,
  });
  contacts.set(id, {
    id,
    userType: userType as UserContact['userType'],
    status: 'ACTIVE',
    fullName: 'Test User',
    email: null,
    phone: `+9190000${String(contacts.size).padStart(5, '0')}`,
    phoneVerified,
  });
  return id;
};

const NO_GRANTS: Grants = { permissions: [], warehouses: {} };

/** A signed-in CUSTOMER (farmer). */
export const farmer = (phoneVerified = true) => register('CUSTOMER', NO_GRANTS, phoneVerified);
/** A signed-in FarmX Vet app account (D-81). */
export const vetUser = (phoneVerified = true) => register('VET', NO_GRANTS, phoneVerified);
/** A signed-in staff user (must be refused by farmer routes). */
export const staffUser = () => register('INTERNAL', NO_GRANTS);
/** Staff with GLOBAL keys and optional per-warehouse keys. */
export const staff = (permissions: string[], warehouses: Record<string, string[]> = {}) =>
  register('INTERNAL', { permissions, warehouses });

/** Farms the farm-service stub knows. */
export const farms = new Map<string, FarmView>();
/** Calls to the farm-service stub (cache checks). */
export const stats = { farmLookups: 0 };

export const newFarm = (
  ownerId: string,
  status = 'ACTIVE',
  extra: { territoryCode?: string; productionTypes?: string[] } = {},
): string => {
  const id = randomUUID();
  farms.set(id, {
    id,
    farmCode: `FX-WG-L-${String(farms.size + 1).padStart(5, '0')}`,
    name: 'Sri Lakshmi Poultry',
    status,
    productionTypes: extra.productionTypes ?? ['LAYER'],
    owner: { userId: ownerId },
    location: { territoryCode: extra.territoryCode ?? 'WG', districtName: 'West Godavari' },
  });
  return id;
};

/** Orders the order-service stub knows (vet-context, context.orderId). */
export const orders = new Map<string, OrderView>();

export const newOrder = (farmId: string, userId: string): OrderView => {
  const o: OrderView = {
    id: randomUUID(),
    orderNo: `ORD-261128-${String(orders.size + 1).padStart(6, '0')}`,
    status: 'DELIVERED',
    farmId,
    userId,
    placedAt: new Date().toISOString(),
    lines: [
      {
        lineNo: 1,
        variantId: randomUUID(),
        sku: 'VAC-ND-1000',
        name: 'ND Lasota vaccine 1000 ds',
        qty: 2,
      },
    ],
  };
  orders.set(o.id, o);
  return o;
};

/** Calls to the payment-service stub (one payment per consultation, like the real service). */
export const payments = {
  created: new Map<string, { paymentId: string; amountPaise: number; userId: string }>(),
  cancelled: [] as string[],
};

/** Products the product-service stub knows (clinical facts by variant id). */
export const products = new Map<string, ClinicalFacts>();

export const newProduct = (over: Partial<ClinicalFacts> = {}): ClinicalFacts => {
  const p: ClinicalFacts = {
    variantId: randomUUID(),
    productId: randomUUID(),
    productName: 'Enrofloxacin 20 % WSP',
    variantName: '1 kg',
    genericName: 'Enrofloxacin',
    manufacturerName: 'Vet Pharma Ltd',
    packSize: '1.000',
    packUnit: 'KG',
    dosageForm: 'POWDER',
    routes: ['WATER'],
    species: ['CHICKEN'],
    ingredients: [
      {
        name: 'Enrofloxacin',
        strength: '200.0000',
        unit: 'MG',
        perQuantity: '1.0000',
        perUnit: 'G',
      },
    ],
    withdrawalMeatDays: 8,
    withdrawalEggDays: 5,
    isAntimicrobial: true,
    isPrescriptionRequired: true,
    imageUrl: null,
    isActive: true,
    ...over,
  };
  products.set(p.variantId, p);
  return p;
};

/** Variants the inventory stub reports as out of stock near the farm. */
export const outOfStock = new Set<string>();

/** Calls to the order-service stub (Rx cart lines, direct cycle orders, statuses for the sweep). */
export const orderCalls = {
  cart: [] as {
    userId: string;
    lines: { variantId: string; qty: number; rxId: string; rxItemId: string }[];
  }[],
  direct: new Map<
    string,
    {
      id: string;
      orderNo: string;
      key: string;
      userId: string;
      lines: { variantId: string; qty: number; rxId: string; rxItemId: string }[];
    }
  >(),
  statuses: new Map<string, string>(),
  /** cancel-unpaid: what order-service answers ('down' = 503). */
  cancelResult: 'CANCELLED' as 'CANCELLED' | 'CLOSED' | 'PAID' | 'ABSENT' | 'down',
  cancelled: [] as string[],
  /** rx-line-cancel: 'ok', 'shipped' (409 NOT_CANCELLABLE) or 'down' (503). */
  lineMode: 'ok' as 'ok' | 'shipped' | 'down',
  lineRefunds: [] as {
    orderId: string;
    sourceRef: string;
    lines: { variantId: string; qty: number }[];
  }[],
  /** Runs while a direct order is being placed (races). */
  onPlace: undefined as undefined | (() => Promise<void>),
};

/** Offline pushes the BullMQ stub was asked to schedule. */
export const pushes: { conversationId: string; userId: string }[] = [];

export const TELEPHONY_SECRET = 'it-telephony-secret-0123456789abcdef0123';

const memoryRedis = () => {
  const store = new Map<string, string>();
  const zsets = new Map<string, Map<string, number>>();
  const zset = (k: string) => {
    let z = zsets.get(k);
    if (z === undefined) zsets.set(k, (z = new Map<string, number>()));
    return z;
  };
  return {
    get: (k: string) => Promise.resolve(store.get(k) ?? null),
    mget: (...keys: string[]) => Promise.resolve(keys.map((k) => store.get(k) ?? null)),
    set: (k: string, v: string) => {
      store.set(k, v);
      return Promise.resolve('OK');
    },
    del: (...keys: string[]) => {
      let n = 0;
      for (const k of keys) if (store.delete(k)) n += 1;
      return Promise.resolve(n);
    },
    incr: (k: string) => {
      const v = Number(store.get(k) ?? '0') + 1;
      store.set(k, String(v));
      return Promise.resolve(v);
    },
    zadd: (k: string, score: number, member: string) => {
      zset(k).set(member, score);
      return Promise.resolve(1);
    },
    zrem: (k: string, member: string) => Promise.resolve(zset(k).delete(member) ? 1 : 0),
    zremrangebyscore: (k: string, min: number, max: number) => {
      let n = 0;
      for (const [m, s] of zset(k))
        if (s >= min && s <= max) {
          zset(k).delete(m);
          n += 1;
        }
      return Promise.resolve(n);
    },
    zrangebyscore: (k: string, min: number) =>
      Promise.resolve([...zset(k)].filter(([, s]) => s >= min).map(([m]) => m)),
    // Lua (rate limiter, cache lock) → "Redis down" for that call → allow / load directly.
    getdel: (k: string) => {
      const v = store.get(k) ?? null;
      store.delete(k);
      return Promise.resolve(v);
    },
    exists: (...keys: string[]) => Promise.resolve(keys.filter((k) => store.has(k)).length),
    eval: () => Promise.reject(new Error('no lua in tests')),
    ping: () => Promise.resolve('PONG'),
    quit: () => Promise.resolve('OK'),
  };
};

export const buildTestApp = async (env: Record<string, string> = {}): Promise<FastifyInstance> => {
  const app = await buildApp({
    NODE_ENV: 'test',
    LOG_LEVEL: process.env.IT_LOG_LEVEL ?? 'silent',
    DATABASE_URL: DB_URL,
    DB_POOL_SIZE: '20',
    INTERNAL_SERVICE_TOKEN: INTERNAL_TOKEN,
    REALTIME_TRANSPORT: 'local',
    VET_TELEPHONY_WEBHOOK_SECRET: TELEPHONY_SECRET,
    // D-81 P4: in-app calls off unless a suite turns them on (VIDEO stays unbookable).
    VET_RTC_PROVIDER: 'none',
    ...env,
  });
  app.diContainer.register({
    redis: asValue(memoryRedis() as never),
    tokenVerifier: asValue((token: string) => {
      const u = users.get(token);
      return u === undefined ? Promise.reject(new Error('bad token')) : Promise.resolve(u.user);
    }),
    accessClient: asValue({
      grants: (userId: string) => Promise.resolve(users.get(userId)?.grants ?? NO_GRANTS),
    } as never),
    authClient: asValue({
      contact: (userId: string) => Promise.resolve(contacts.get(userId) ?? null),
      byPhone: (phone: string) => {
        const c = [...contacts.values()].find((x) => x.phone === phone);
        return Promise.resolve(
          c === undefined ? null : { id: c.id, userType: c.userType, status: c.status },
        );
      },
    } as never),
    farmClient: asValue({
      view: (farmId: string) => {
        stats.farmLookups += 1;
        return Promise.resolve(farms.get(farmId) ?? null);
      },
      batch: (ids: readonly string[]) =>
        Promise.resolve(new Map([...farms].filter(([id]) => ids.includes(id)))),
    } as never),
    productClient: asValue({
      clinical: (ids: readonly string[]) =>
        Promise.resolve(
          new Map(ids.flatMap((id) => (products.has(id) ? [[id, products.get(id)]] : []))),
        ),
      equivalents: (variantId: string) => {
        const p = products.get(variantId);
        if (p === undefined) return Promise.resolve([]);
        return Promise.resolve(
          [...products.values()]
            .filter((e) => e.genericName === p.genericName && e.dosageForm === p.dosageForm)
            .map((e) => ({ ...e, sameProduct: e.productId === p.productId })),
        );
      },
    } as never),
    inventoryClient: asValue({
      shortfall: (_pin: string, lines: { variantId: string }[]) =>
        Promise.resolve(
          new Set(lines.filter((l) => outOfStock.has(l.variantId)).map((l) => l.variantId)),
        ),
    } as never),
    offlinePushQueue: asValue({
      schedule: (conversationId: string, userId: string) => {
        pushes.push({ conversationId, userId });
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    } as never),
    orderClient: asValue({
      view: (orderId: string) => Promise.resolve(orders.get(orderId) ?? null),
      addRxLines: (
        userId: string,
        lines: { variantId: string; qty: number; rxId: string; rxItemId: string }[],
      ) => {
        orderCalls.cart.push({ userId, lines });
        return Promise.resolve({ added: lines.length });
      },
      cancelUnpaid: (orderId: string) => {
        if (orderCalls.cancelResult === 'down')
          return Promise.reject(new ServiceUnavailableError('order-service is down'));
        orderCalls.cancelled.push(orderId);
        return Promise.resolve(orderCalls.cancelResult);
      },
      cancelRxLine: (
        orderId: string,
        input: { sourceRef: string; lines: { variantId: string; qty: number }[] },
      ) => {
        if (orderCalls.lineMode === 'down')
          return Promise.reject(new ServiceUnavailableError('order-service is down'));
        if (orderCalls.lineMode === 'shipped')
          return Promise.reject(new ConflictError('NOT_CANCELLABLE'));
        orderCalls.lineRefunds.push({ orderId, sourceRef: input.sourceRef, lines: input.lines });
        return Promise.resolve();
      },
      quoteDirect: () => Promise.resolve({ invoice: { finalPayable: '1180.00' } }),
      placeDirect: async (input: {
        userId: string;
        key: string;
        lines: { variantId: string; qty: number; rxId: string; rxItemId: string }[];
      }) => {
        const id = uuidv5(`${input.userId}:direct:${input.key}`, CHECKOUT_NS);
        const prev = orderCalls.direct.get(id);
        const orderNo = `ORD-261129-${String(orderCalls.direct.size + 1).padStart(6, '0')}`;
        const o = prev ?? { id, orderNo, key: input.key, userId: input.userId, lines: input.lines };
        orderCalls.direct.set(id, o);
        orderCalls.statuses.set(id, 'PENDING_PAYMENT');
        await orderCalls.onPlace?.();
        return {
          order: { id, orderNo: o.orderNo, grandTotal: '1180.00', status: 'PENDING_PAYMENT' },
          payment: { paymentId: randomUUID(), status: 'PENDING' },
          replayed: prev !== undefined,
        };
      },
      statuses: (ids: readonly string[]) =>
        Promise.resolve(
          new Map(
            ids.flatMap((id) =>
              orderCalls.statuses.has(id) ? [[id, orderCalls.statuses.get(id)!]] : [],
            ),
          ),
        ),
    } as never),
    paymentClient: asValue({
      createVetPayment: (input: {
        referenceId: string;
        userId: string;
        amountPaise: number;
        expiresAt: Date;
      }) => {
        let p = payments.created.get(input.referenceId);
        if (p === undefined) {
          p = { paymentId: randomUUID(), amountPaise: input.amountPaise, userId: input.userId };
          payments.created.set(input.referenceId, p);
        }
        return Promise.resolve({
          paymentId: p.paymentId,
          paymentNo: 'TXN-261128-TEST0001',
          status: 'PENDING',
          provider: 'MOCK',
          keyId: 'mock_key',
          providerOrderId: `order_${p.paymentId.slice(0, 8)}`,
          amountPaise: p.amountPaise,
          amount: (p.amountPaise / 100).toFixed(2),
          currency: 'INR',
          expiresAt: input.expiresAt.toISOString(),
        });
      },
      cancel: (paymentId: string) => {
        payments.cancelled.push(paymentId);
        return Promise.resolve('CANCELLED');
      },
    } as never),
    mediaClient: asValue({
      verify: (receipt: string, _uploader: string, _field: string, purpose = 'vet_document') =>
        receipt.startsWith('video')
          ? {
              key: `vet-clinical/${receipt.replace(/[^A-Za-z0-9]/g, '')}.mp4`,
              kind: 'video',
              mime: 'video/mp4',
              size: 2048,
              fileName: 'clip.mp4',
            }
          : {
              key: `${purpose === 'vet_clinical' ? 'vet-clinical' : 'vet'}/${receipt.replace(/[^A-Za-z0-9]/g, '')}.pdf`,
              kind: 'document',
              mime: 'application/pdf',
              size: 1,
              fileName: null,
            },
      signRead: (keys: readonly string[]) =>
        Promise.resolve(Object.fromEntries(keys.map((k) => [k, `https://signed.test/${k}`]))),
    } as never),
  });
  await app.ready();
  return app;
};

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export const call = (
  app: FastifyInstance,
  method: Method,
  url: string,
  token: string | null,
  payload?: unknown,
  headers: Record<string, string> = {},
) =>
  app.inject({
    method,
    url,
    headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...headers },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

/** D-84: what accounting-service reads for these consultations or lab bookings. */
export const booksOf = async (
  app: FastifyInstance,
  feed: 'consultations' | 'lab-bookings',
  ids: string[],
) => {
  const out = new Map<string, Record<string, unknown>>();
  for (let after = ''; ;) {
    const url = `/internal/vet/accounting/${feed}?limit=500${after}`;
    const page = data<{ items: { id: string }[]; nextCursor: string | null }>(
      await call(app, 'GET', url, null, undefined, { 'x-internal-token': INTERNAL_TOKEN }),
    );
    for (const row of page.items) if (ids.includes(row.id)) out.set(row.id, row);
    if (page.nextCursor === null) return ids.map((id) => out.get(id));
    after = `&after=${encodeURIComponent(page.nextCursor)}`;
  }
};

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed test reads
export const data = <T = Record<string, unknown>>(res: LightMyRequestResponse) =>
  res.json<{ data: T }>().data;

export const errorOf = (res: LightMyRequestResponse) =>
  res.json<{ error: { code: string; message: string; details?: Record<string, unknown> } }>().error;
