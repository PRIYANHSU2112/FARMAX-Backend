import { randomInt, randomUUID } from 'node:crypto';

import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { VENDOR_ROLE_TEMPLATES } from '../../src/features/access/permissions.catalog.js';

/**
 * D-79 P11 concurrency against REAL Postgres + Redis (skipped without AUTH_IT_DATABASE_URL):
 * a saga step re-run never sends a second invitation, a roll back + re-approve (next runNo) sends a
 * new one, and two Vendor Admins removing each other at once leave exactly one (LAST_VENDOR_ADMIN).
 */
const DB_URL = process.env.AUTH_IT_DATABASE_URL;
const TOKEN = 'internal-token-for-tests-0123456789abcdef';
const internal = { [INTERNAL_TOKEN_HEADER]: TOKEN };

interface Invite {
  userId: string;
  created: boolean;
  replayed: boolean;
  invitationSent: boolean;
}

describe.skipIf(DB_URL === undefined)('D-79 vendor access races (Postgres + Redis)', () => {
  let app: FastifyInstance;
  const run = String(randomInt(100_000, 999_999));
  const actorUserId = randomUUID();

  const put = (url: string, payload: object) => app.inject({ method: 'PUT', url, payload, headers: internal });
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload, headers: internal });
  const invite = (key: string, vendorId: string, email: string, roleKey = 'vendor_admin') =>
    put(`/internal/access/vendor-invites/${key}`, { vendorId, email, fullName: 'Kiran Rao', roleKey, actorUserId, reason: 'IT invite' });

  beforeAll(async () => {
    app = await buildApp({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: DB_URL,
      REDIS_CACHE_URL: 'redis://localhost:6379/11',
      SMS_PROVIDER: 'console',
      INTERNAL_SERVICE_TOKEN: TOKEN,
    });
    await app.ready();
    const db = app.diContainer.resolve('db');
    // The fixed vendor roles `pnpm db:seed` makes (upsert = seed-free test; a seeded role is kept).
    for (const t of VENDOR_ROLE_TEMPLATES.filter((r) => r.key === 'vendor_admin' || r.key === 'vendor_viewer')) {
      const ids = await Promise.all(
        t.permissions.map((key) => {
          const [module = '', action = ''] = key.split('.');
          return db.permission.upsert({
            where: { key },
            create: { key, module, action, description: key, allowedScopes: ['VENDOR'] },
            update: {},
            select: { id: true },
          });
        }),
      );
      await db.role.upsert({
        where: { key: t.key },
        create: {
          key: t.key,
          name: t.name,
          audience: 'VENDOR',
          isSystem: true,
          mfaRequired: true,
          permissions: { create: ids.map((p) => ({ permissionId: p.id })) },
        },
        update: {},
      });
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('saga step re-run ×5 at once: one user, one invitation; roll back + next run sends a new one', async () => {
    const vendorId = randomUUID();
    const appId = randomUUID();
    const email = `owner.${run}@vendor-it.in`;
    const first = await Promise.all(Array.from({ length: 5 }, () => invite(`app:${appId}:1`, vendorId, email)));
    expect(first.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    const answers = first.map((r) => r.json<{ data: Invite }>().data);
    expect(new Set(answers.map((a) => a.userId)).size).toBe(1);
    expect(answers.filter((a) => a.invitationSent)).toHaveLength(1);
    expect(answers.filter((a) => a.created)).toHaveLength(1);

    const later = (await invite(`app:${appId}:1`, vendorId, email)).json<{ data: Invite }>().data;
    expect(later).toMatchObject({ replayed: true, invitationSent: false });

    const revoked = await post(`/internal/access/vendor-invites/app:${appId}:1/revoke`, { actorUserId, reason: 'IT roll back' });
    expect(revoked.statusCode).toBe(200);
    const next = (await invite(`app:${appId}:2`, vendorId, email)).json<{ data: Invite }>().data;
    expect(next).toMatchObject({ userId: answers[0]?.userId, replayed: false, invitationSent: true });

    const db = app.diContainer.resolve('db');
    const rows = await db.authVendorInvite.findMany({ where: { vendorId }, select: { key: true, revokedAt: true }, orderBy: { key: 'asc' } });
    expect(rows.map((r) => [r.key.endsWith(':1'), r.revokedAt !== null])).toEqual([
      [true, true],
      [false, false],
    ]);
  });

  it('two Vendor Admins deactivating each other at once: exactly one stays (409 LAST_VENDOR_ADMIN)', async () => {
    const vendorId = randomUUID();
    const db = app.diContainer.resolve('db');
    const a = (await invite(`vendor:${vendorId}:1`, vendorId, `a.${run}@vendor-it.in`)).json<{ data: Invite }>().data;
    const b = (await invite(`vendor:${vendorId}:2`, vendorId, `b.${run}@vendor-it.in`)).json<{ data: Invite }>().data;
    // Only ACTIVE accounts count as admins (invited ones have not signed in yet).
    await db.user.updateMany({ where: { id: { in: [a.userId, b.userId] } }, data: { status: 'ACTIVE' } });

    const off = (userId: string) =>
      post(`/internal/access/vendor-team/${vendorId}/users/${userId}`, { status: 'DEACTIVATED', actorUserId, reason: 'IT race' });
    const [ra, rb] = await Promise.all([off(a.userId), off(b.userId)]);
    expect([ra.statusCode, rb.statusCode].sort()).toEqual([200, 409]);
    const refused = ra.statusCode === 409 ? ra : rb;
    expect(refused.json<{ error: { details: { reason: string } } }>().error.details.reason).toBe('LAST_VENDOR_ADMIN');

    // The one left cannot be removed either; a Viewer can.
    const left = ra.statusCode === 409 ? a.userId : b.userId;
    const remove = await post(`/internal/access/vendor-team/${vendorId}/users/${left}/remove`, { actorUserId, reason: 'IT remove' });
    expect(remove.statusCode).toBe(409);
    const viewer = (await invite(`vendor:${vendorId}:3`, vendorId, `v.${run}@vendor-it.in`, 'vendor_viewer')).json<{ data: Invite }>().data;
    expect((await post(`/internal/access/vendor-team/${vendorId}/users/${viewer.userId}/remove`, { actorUserId, reason: 'IT remove' })).statusCode).toBe(200);
  });
});
