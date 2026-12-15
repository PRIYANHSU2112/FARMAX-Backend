import { randomInt } from 'node:crypto';

import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';
import type { AuthUser } from '@farmx/common/types';
import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

/**
 * D-78 C54 / N26 / N27 / N28 / N34 against REAL Postgres (token verifier stubbed, no Redis needed):
 *   AUTH_IT_DATABASE_URL=postgresql://farmx@127.0.0.1:5434/farmx npx vitest run tests/integration/me.profile.db.test.ts
 */
const DB_URL = process.env.AUTH_IT_DATABASE_URL;
const TOKEN = 'internal-token-for-tests-0123456789abcdef';
const auth = { authorization: 'Bearer test-token' };

describe.skipIf(DB_URL === undefined)('D-78 my profile, preferences and activity (Postgres)', () => {
  let app: FastifyInstance;
  let me = '';
  let boss = '';
  const run = String(randomInt(100_000, 999_999));

  beforeAll(async () => {
    app = await buildApp({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: DB_URL,
      INTERNAL_SERVICE_TOKEN: TOKEN,
    });
    // No Redis here: every cache call misses (the access cache falls back to Postgres).
    const miss = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : () => Promise.resolve(null)) });
    app.diContainer.register({ redis: asValue(miss as never) });
    await app.ready();
    const db = app.diContainer.resolve('db');
    boss = (await db.user.create({ data: { userType: 'INTERNAL', email: `boss.${run}@farmx-it.in`, fullName: 'Lakshmi Rao', status: 'ACTIVE' } })).id;
    me = (
      await db.user.create({
        data: {
          userType: 'INTERNAL',
          email: `staff.${run}@farmx-it.in`,
          fullName: 'Suresh Babu',
          status: 'ACTIVE',
          department: 'Warehouse Operations',
          reportingToUserId: boss,
          joinedAt: new Date('2024-06-01T00:00:00Z'),
          employmentType: 'PERMANENT',
        },
      })
    ).id;
    const caller = { id: me, sessionId: 's', jti: 'j', userType: 'INTERNAL', roles: [], scope: 'full', expiresAt: 4_102_444_800 } as unknown as AuthUser;
    app.diContainer.register({ tokenVerifier: asValue(() => Promise.resolve(caller)) });
    await db.authEvent.create({
      data: { userId: me, type: 'LOGIN_SUCCESS', success: true, ip: '49.204.11.87', userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Safari/537.36' },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('C54: staff edit personal details; work details are read-only and shown with the manager', async () => {
    const ok = await app.inject({
      method: 'PATCH',
      url: '/me',
      headers: auth,
      payload: {
        dateOfBirth: '1991-03-14',
        gender: 'MALE',
        addresses: { current: { line1: '12-4 Gandhi Road', city: 'Eluru', pinCode: '534001' }, permanent: null },
      },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    const body = JSON.parse(ok.body) as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({
      dateOfBirth: '1991-03-14',
      gender: 'MALE',
      department: 'Warehouse Operations',
      joinedAt: '2024-06-01',
      employmentType: 'PERMANENT',
      reportingTo: { id: boss, fullName: 'Lakshmi Rao' },
    });
    expect((await app.inject({ method: 'PATCH', url: '/me', headers: auth, payload: { fullName: 'Other' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: '/me', headers: auth, payload: { department: 'Sales' } })).statusCode).toBe(422);
    expect((await app.inject({ method: 'PATCH', url: '/me', headers: auth, payload: { dateOfBirth: '2024-01-01' } })).statusCode).toBe(422);
  });

  it('N28 / N34: versioned preferences, English only, IANA timezone', async () => {
    const get = JSON.parse((await app.inject({ method: 'GET', url: '/me/preferences', headers: auth })).body) as { data: { version: number; dateFormat: string } };
    expect(get.data).toMatchObject({ version: 0, dateFormat: 'DD/MM/YYYY' });
    const put = (payload: object) => app.inject({ method: 'PUT', url: '/me/preferences', headers: auth, payload });
    const [a, b] = await Promise.all([
      put({ expectedVersion: 0, dateFormat: 'YYYY-MM-DD' }),
      put({ expectedVersion: 0, timezone: 'Asia/Kolkata' }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect((await put({ expectedVersion: 1, timezone: 'Mars/Base' })).statusCode).toBe(422);
    expect((await put({ expectedVersion: 1, language: 'hi' })).statusCode).toBe(422);
    const internal = await app.inject({ method: 'GET', url: `/internal/users/${me}/panel-profile`, headers: { [INTERNAL_TOKEN_HEADER]: TOKEN } });
    expect(internal.statusCode).toBe(200);
    expect((JSON.parse(internal.body) as { data: { preferences: { version: number } } }).data.preferences.version).toBe(1);
  });

  it('N26 / N27: own activity (sign-ins + profile / preference changes), masked IP, CSV', async () => {
    const res = await app.inject({ method: 'GET', url: '/me/activity', headers: auth });
    expect(res.statusCode, res.body).toBe(200);
    const rows = (JSON.parse(res.body) as { data: { type: string; ipMasked: string | null; browser: string | null }[] }).data;
    expect(rows.map((r) => r.type)).toEqual(expect.arrayContaining(['LOGIN_OK', 'PROFILE_UPDATED', 'PREFERENCES_UPDATED']));
    expect(rows.find((r) => r.type === 'LOGIN_OK')).toMatchObject({ ipMasked: '49.204.11.xxx', browser: 'Chrome' });
    const logins = (JSON.parse((await app.inject({ method: 'GET', url: '/me/activity?type=LOGIN_OK', headers: auth })).body) as { data: unknown[] }).data;
    expect(logins).toHaveLength(1);
    const page = JSON.parse((await app.inject({ method: 'GET', url: '/me/activity?limit=1', headers: auth })).body) as { meta: { nextCursor: string | null } };
    expect(page.meta.nextCursor).not.toBeNull();
    const csv = await app.inject({ method: 'GET', url: '/me/activity/export.csv', headers: auth });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.body.split('\n')[0]).toBe('At,Type,Device,Browser,City,IP');
    expect((await app.inject({ method: 'GET', url: '/me/activity?from=2026-01-01&to=2026-12-01', headers: auth })).statusCode).toBe(422);
  });
});
