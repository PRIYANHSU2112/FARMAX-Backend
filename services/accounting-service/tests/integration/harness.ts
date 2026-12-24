import { createHmac, randomUUID } from 'node:crypto';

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
export const INTERNAL_TOKEN = 'accounting-test-internal-token-0123456789';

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
    INTERNAL_SERVICE_TOKEN: INTERNAL_TOKEN,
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

/** What is in the books: per account (+ debit, − credit) of the entries with these keys, and their day. */
export const booksOf = (app: FastifyInstance) => {
  const db = app.diContainer.resolve('db');
  return {
    booked: async (...keys: string[]): Promise<Record<string, number>> => {
      const lines = await db.accJournalLine.findMany({
        where: { journal: { sourceKey: { in: keys } } },
        include: { account: { select: { systemKey: true } } },
      });
      const sums: Record<string, number> = {};
      for (const l of lines) {
        const key = l.account.systemKey ?? '?';
        sums[key] = (sums[key] ?? 0) + Number(l.debitPaise) - Number(l.creditPaise);
      }
      return Object.fromEntries(Object.entries(sums).filter(([, v]) => v !== 0));
    },
    dayOf: async (key: string): Promise<string | undefined> =>
      (await db.accJournal.findUnique({ where: { sourceKey: key } }))?.entryDate
        .toISOString()
        .slice(0, 10),
    /** Debits − credits of one party on one account. */
    owes: async (type: string, refId: string, systemKey: string): Promise<number> => {
      const sum = await db.accJournalLine.aggregate({
        where: { account: { systemKey }, party: { type, refId } },
        _sum: { debitPaise: true, creditPaise: true },
      });
      return Number(sum._sum.debitPaise ?? 0) - Number(sum._sum.creditPaise ?? 0);
    },
  };
};

/** An upload as media-service signs it for the person who sent the file. */
export const upload = (
  uploaderId: string,
  purpose: 'bank_proof' | 'vendor_document',
  fileName = 'scan.pdf',
): string => {
  const body = Buffer.from(
    JSON.stringify({
      purpose,
      key: `private/${purpose}/${randomUUID()}.pdf`,
      uploaderId,
      mime: 'application/pdf',
      size: 1_000,
      fileName,
      scanStatus: 'CLEAN',
      exp: Math.floor(Date.now() / 1_000) + 600,
    }),
  ).toString('base64url');
  return `${body}.${createHmac('sha256', INTERNAL_TOKEN).update(body).digest('base64url')}`;
};

export const issuesOf = (res: LightMyRequestResponse): string[] =>
  (
    res.json<{ error?: { details?: { issues?: { path: string }[] } } }>().error?.details?.issues ??
    []
  ).map((i) => i.path);

export const reasonOf = (res: LightMyRequestResponse): string | undefined =>
  res.json<{ error?: { details?: { reason?: string } } }>().error?.details?.reason;
