import { randomUUID } from 'node:crypto';

import { istMonthRange } from '@farmx/common/metrics';
import type { AuthUser } from '@farmx/common/types';
import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

/** D-76 farm metrics SQL against a real Postgres (FARM_IT_DATABASE_URL; never Neon). */
const DB_URL = process.env.FARM_IT_DATABASE_URL;
const REDIS_URL = process.env.FARM_IT_REDIS_URL ?? 'redis://localhost:6379/5';

const staff = (id: string) =>
  ({
    id,
    sessionId: 's',
    jti: 'j',
    userType: 'INTERNAL',
    roles: [],
    scope: 'full',
    expiresAt: 4_102_444_800,
  }) as unknown as AuthUser;
const viewer = randomUUID();
const ownerUser = randomUUID();
const ownerId = randomUUID();
const territoryCode = `M${randomUUID().slice(0, 2).toUpperCase()}`;
const ids = [randomUUID(), randomUUID(), randomUUID()];
let app: FastifyInstance;

describe.skipIf(DB_URL === undefined)('D-76 farm metrics (real DB)', () => {
  beforeAll(async () => {
    app = await buildApp({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: DB_URL,
      REDIS_CACHE_URL: REDIS_URL,
    });
    app.diContainer.register({
      tokenVerifier: asValue((t: string) => Promise.resolve(staff(t))),
      accessClient: asValue({
        hasPermission: (userId: string, key: string) =>
          Promise.resolve(userId === viewer && key === 'customers.view'),
      } as never),
    });
    await app.ready();
    const db = app.diContainer.resolve('db');
    await db.territory.create({
      data: { code: territoryCode, name: 'IT M', districtName: 'Eluru', stateCode: '37' },
    });
    await db.farmOwner.create({ data: { id: ownerId, userId: ownerUser, fullName: 'IT Owner' } });
  });

  afterAll(async () => {
    const db = app.diContainer.resolve('db');
    await db.farm.deleteMany({ where: { id: { in: ids } } });
    await db.farmOwner.deleteMany({ where: { id: ownerId } });
    await db.territory.deleteMany({ where: { code: territoryCode } });
    await app.close();
  });

  it('registered skips DRAFT and MERGED; verified = ACTIVE; new by persona and month', async () => {
    const repo = app.diContainer.resolve('farmsRepository');
    const now = new Date();
    const month = new Date(now.getTime() + 19_800_000).toISOString().slice(0, 7);
    const gte = istMonthRange(month).gte;
    const totals0 = await repo.totals();
    const rows0 = await repo.newByMonth(gte);
    const db = app.diContainer.resolve('db');
    const farm = (id: string, status: string, category: string, extra: object) =>
      db.farm.create({
        data: {
          id,
          ownerId,
          category: category as never,
          name: `IT ${id.slice(0, 4)}`,
          nameNormalized: `it ${id}`,
          pinCode: '534211',
          territoryCode,
          createdByUserId: ownerUser,
          status: status as never,
          ...extra,
        },
      });
    await farm(ids[0]!, 'DRAFT', 'POULTRY_FARM', {});
    await farm(ids[1]!, 'ACTIVE', 'HATCHERY', {
      submittedAt: now,
      activatedAt: now,
      farmCode: `IT-M-${ids[1]!.slice(0, 8)}`,
    });
    await farm(ids[2]!, 'MERGED', 'HATCHERY', { submittedAt: now });

    const totals = await repo.totals();
    expect(totals.registered - totals0.registered).toBe(1);
    expect(totals.verified - totals0.verified).toBe(1);
    const hatch = (rows: Awaited<ReturnType<typeof repo.newByMonth>>) =>
      rows.find((r) => r.month === month && r.persona === 'HATCHERY') ?? {
        registered: 0,
        verified: 0,
      };
    expect(hatch(await repo.newByMonth(gte)).registered - hatch(rows0).registered).toBe(1);
    expect(hatch(await repo.newByMonth(gte)).verified - hatch(rows0).verified).toBe(1);

    const ok = await app.inject({
      url: '/admin/farms/metrics',
      headers: { authorization: `Bearer ${viewer}` },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json<{ data: { byMonth: unknown[] } }>().data.byMonth).toHaveLength(52);
    const denied = await app.inject({
      url: '/admin/farms/metrics',
      headers: { authorization: `Bearer ${randomUUID()}` },
    });
    expect(denied.statusCode).toBe(403);
  });
});
