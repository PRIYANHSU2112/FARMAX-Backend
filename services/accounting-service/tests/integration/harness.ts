import { randomUUID } from 'node:crypto';

import type { AuthUser } from '@farmx/common/types';
import { asValue } from 'awilix';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

import { buildApp } from '../../src/app.js';

/**
 * accounting-service against REAL Postgres (Redis in memory, auth faked: the bearer token IS the
 * user id):
 *   ACCOUNTING_IT_DATABASE_URL=postgresql://farmx@127.0.0.1:5434/farmx npx vitest run tests/integration
 * Skipped when the variable is not set. The books must be in TEST mode: some tests rebuild them.
 */
export const DB_URL = process.env.ACCOUNTING_IT_DATABASE_URL;

/** Strings with TTL + NX: idempotency and rate limits. */
class MemoryRedis {
  private readonly store = new Map<string, string>();

  get(key: string): Promise<string | null> {
    return Promise.resolve(this.store.get(key) ?? null);
  }

  set(key: string, value: string, ...args: (string | number)[]): Promise<'OK' | null> {
    if (args.includes('NX') && this.store.has(key)) return Promise.resolve(null);
    this.store.set(key, value);
    return Promise.resolve('OK');
  }

  del(...keys: string[]): Promise<number> {
    return Promise.resolve(keys.filter((key) => this.store.delete(key)).length);
  }

  /** Rate limits: always the first hit of a window. */
  eval(): Promise<[number, number]> {
    return Promise.resolve([1, 60]);
  }

  quit(): Promise<'OK'> {
    return Promise.resolve('OK');
  }
}

const users = new Map<string, { user: AuthUser; permissions: string[] }>();
const ALL = [
  'accounting.view',
  'accounting.manage',
  'accounting.approve',
  'accounting.close',
  'accounting.reopen',
];

/** A staff user with these role keys and permissions. */
export const staff = (roles: string[], permissions: string[]): string => {
  const id = randomUUID();
  users.set(id, {
    user: {
      id,
      sessionId: 's',
      jti: 'j',
      userType: 'INTERNAL',
      roles,
      scope: 'full',
      expiresAt: 0,
    } as unknown as AuthUser,
    permissions,
  });
  return id;
};
export const finance = () =>
  staff(
    ['finance'],
    ['accounting.view', 'accounting.manage', 'accounting.approve', 'accounting.close'],
  );
export const superAdmin = () => staff(['super_admin'], ALL);
export const managingDirector = () =>
  staff(['managing_director'], ['accounting.view', 'accounting.reopen']);
/** Holds every permission by mistake: the role alone must keep it read-only. */
export const charteredAccountant = () => staff(['chartered_accountant'], ALL);

export const buildTestApp = async (): Promise<FastifyInstance> => {
  const app = await buildApp({
    NODE_ENV: 'test',
    LOG_LEVEL: process.env.ACCOUNTING_IT_LOG ?? 'silent',
    DATABASE_URL: DB_URL,
    DB_POOL_SIZE: '12',
  });
  app.diContainer.register({
    redis: asValue(new MemoryRedis() as never),
    accessClient: asValue({
      hasPermission: (userId: string, key: string) =>
        Promise.resolve(users.get(userId)?.permissions.includes(key) ?? false),
    } as never),
    tokenVerifier: asValue((token: string) => {
      const u = users.get(token);
      return u === undefined ? Promise.reject(new Error('bad token')) : Promise.resolve(u.user);
    }),
  });
  await app.ready();
  return app;
};

export const call = (
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  r: { user?: string; payload?: object; key?: string } = {},
) =>
  app.inject({
    method,
    url: `/admin/accounting${path}`,
    headers: {
      ...(r.user === undefined ? {} : { authorization: `Bearer ${r.user}` }),
      'idempotency-key': r.key ?? randomUUID(),
    },
    ...(r.payload === undefined ? {} : { payload: r.payload }),
  });

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed test reads
export const data = <T = Record<string, unknown>>(res: LightMyRequestResponse) =>
  res.json<{ data: T }>().data;

export const reasonOf = (res: LightMyRequestResponse): string | undefined =>
  res.json<{ error?: { details?: { reason?: string } } }>().error?.details?.reason;
