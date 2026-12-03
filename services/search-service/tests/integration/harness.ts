import { randomUUID } from 'node:crypto';

import type { AuthUser } from '@farmx/common/types';
import { asValue } from 'awilix';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { vi } from 'vitest';

import type { Grants } from '../../src/adapters/auth.js';
import type { Embedder } from '../../src/adapters/embedder.js';
import { buildApp } from '../../src/app.js';

/**
 * Integration tests run the real app with fakes for tokens, grants, Redis and (unless E2E)
 * OpenSearch. Database tests need a LOCAL Postgres with the migrations applied (never Neon):
 *   SEARCH_IT_DATABASE_URL=postgresql://farmx:farmx@127.0.0.1:5433/farmx pnpm --filter @farmx/search-service test
 * E2E also needs OpenSearch: SEARCH_E2E=1 OPENSEARCH_URL=http://127.0.0.1:9200.
 * The bearer token IS the user id.
 */
export const DB_URL = process.env.SEARCH_IT_DATABASE_URL;

const users = new Map<string, { user: AuthUser; grants: Grants }>();

const register = (userType: string, grants: Grants): string => {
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
  return id;
};

export const staff = (permissions: string[], warehouses: Record<string, string[]> = {}) =>
  register('INTERNAL', { permissions, warehouses });
export const customer = () => register('CUSTOMER', { permissions: [], warehouses: {} });

export const memoryRedis = () => {
  const store = new Map<string, string>();
  return {
    get: (k: string) => Promise.resolve(store.get(k) ?? null),
    mget: (...keys: string[]) => Promise.resolve(keys.map((k) => store.get(k) ?? null)),
    set: (k: string, v: string) => {
      store.set(k, v);
      return Promise.resolve('OK');
    },
    // Rate limiter (Lua) → "Redis down" → the guard allows.
    eval: () => Promise.reject(new Error('no lua in tests')),
    ping: () => Promise.resolve('PONG'),
    quit: () => Promise.resolve('OK'),
  };
};

/** Deterministic test vectors (3-d) so semantic ranking is predictable. */
export const fakeEmbedder = (
  vectorOf: (text: string) => number[] = () => [1, 0, 0],
): Embedder & {
  embed: ReturnType<typeof vi.fn>;
} => ({
  enabled: true,
  model: 'test-embedding',
  dims: 3,
  embed: vi.fn((texts: readonly string[]) => Promise.resolve(texts.map(vectorOf))),
});

export interface SearchCall {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

/** Fake OpenSearch: records every request; `_search` answers `hits(path)`. */
export const fakeOpenSearch = (
  hits: (
    path: string,
  ) => { _id: string; _score: number; _source: Record<string, unknown> }[] = () => [],
) => {
  const calls: SearchCall[] = [];
  return {
    calls,
    request: vi.fn((method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body: (body ?? {}) as Record<string, unknown> });
      if (path.includes('/_search')) {
        const list = hits(path);
        return Promise.resolve({ hits: { total: { value: list.length }, hits: list } });
      }
      return Promise.resolve({});
    }),
    bulk: vi.fn(() => Promise.resolve([])),
    aliasTarget: vi.fn(() => Promise.resolve('farmx-x-v1')),
  };
};

export const buildTestApp = async (
  overrides: Record<string, unknown> = {},
  env: Record<string, string> = {},
): Promise<FastifyInstance> => {
  const app = await buildApp({
    NODE_ENV: 'test',
    LOG_LEVEL: process.env.IT_LOG_LEVEL ?? 'silent',
    DATABASE_URL: DB_URL ?? 'postgresql://test:test@localhost:5432/farmx_test',
    DB_POOL_SIZE: '10',
    INTERNAL_SERVICE_TOKEN: 'it-internal-token-0123456789abcdef0123456789',
    ...env,
  });
  app.diContainer.register({
    redis: asValue(memoryRedis() as never),
    accessClient: asValue({
      grants: (userId: string) =>
        Promise.resolve(users.get(userId)?.grants ?? { permissions: [], warehouses: {} }),
    } as never),
    tokenVerifier: asValue((token: string) => {
      const u = users.get(token);
      return u === undefined ? Promise.reject(new Error('bad token')) : Promise.resolve(u.user);
    }),
    ...Object.fromEntries(Object.entries(overrides).map(([k, v]) => [k, asValue(v as never)])),
  });
  await app.ready();
  return app;
};

export const call = (
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'DELETE',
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

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed test reads
export const data = <T = Record<string, unknown>>(res: LightMyRequestResponse) =>
  res.json<{ data: T }>().data;

export const errorOf = (res: LightMyRequestResponse) =>
  res.json<{ error: { code: string; message: string; details?: Record<string, unknown> } }>().error;
