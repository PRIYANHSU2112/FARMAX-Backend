import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

/**
 * ads-service (D-73) internal routes against a REAL Postgres (local dev DB, never Neon):
 *   FARM_IT_DATABASE_URL=postgresql://farmx@127.0.0.1:5434/farmx pnpm --filter @farmx/farm-service test
 */
const DB_URL = process.env.FARM_IT_DATABASE_URL;
const TOKEN = 'it-internal-token-0123456789abcdef0123';
const letter = () => String.fromCharCode(65 + Math.floor(Math.random() * 26));
const T = `Z${letter()}${letter()}`;
const PINS = ['5', '6', '7'].map((d) => `9${String(Date.now()).slice(-4)}${d}`);
const ownerIds = [randomUUID(), randomUUID(), randomUUID()];
const userIds = [randomUUID(), randomUUID(), randomUUID()];
const NODE = randomUUID();
const BACKUP = randomUUID();
const farmIds: string[] = [];

let app: FastifyInstance;

const count = (payload: object) =>
  app.inject({
    method: 'POST',
    url: '/internal/farms/audience/count',
    headers: { 'x-internal-token': TOKEN },
    payload,
  });

describe.skipIf(DB_URL === undefined)('ads audience routes (real DB)', () => {
  beforeAll(async () => {
    app = await buildApp({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: DB_URL,
      INTERNAL_SERVICE_TOKEN: TOKEN,
    });
    await app.ready();
    const db = app.diContainer.resolve('db');
    const territory = await db.territory.create({
      data: { code: T, name: 'IT Ads', districtName: 'Eluru', stateCode: '37' },
    });
    const pin = (pinCode: string, mandalName: string, serviceable = true) => ({
      pinCode,
      territoryId: territory.id,
      territoryCode: T,
      districtName: 'Eluru',
      mandalName,
      serviceable,
    });
    await db.pinCode.createMany({
      data: [
        { ...pin(PINS[0]!, 'Pedavegi'), primaryNodeId: NODE, backupNodeId: BACKUP },
        pin(PINS[1]!, 'Denduluru'),
        pin(PINS[2]!, 'Closed', false),
      ],
    });
    const [o1, o2, o3] = ownerIds as [string, string, string];
    await db.farmOwner.createMany({
      data: [
        {
          id: o1,
          userId: userIds[0]!,
          fullName: 'A',
          personalizedOffers: true,
          ageBand: 'AGE_31_45',
        },
        {
          id: o2,
          userId: userIds[1]!,
          fullName: 'B',
          personalizedOffers: true,
          ageBand: 'AGE_60_PLUS',
        },
        {
          id: o3,
          userId: userIds[2]!,
          fullName: 'C',
          personalizedOffers: false,
          ageBand: 'AGE_31_45',
        },
      ],
    });
    const farm = (
      ownerId: string,
      mandalName: string,
      pinCode: string,
      extra: { category?: 'POULTRY_FARM' | 'BACKYARD'; status?: 'ACTIVE' | 'DRAFT' } = {},
    ) => {
      const id = randomUUID();
      farmIds.push(id);
      const status = extra.status ?? 'ACTIVE';
      return {
        id,
        ownerId,
        category: extra.category ?? 'POULTRY_FARM',
        productionTypes:
          extra.category === 'BACKYARD' ? ['BACKYARD' as const] : ['BROILER' as const],
        name: `IT ${id.slice(0, 6)}`,
        nameNormalized: `it ${id.slice(0, 6)}`,
        farmCode: status === 'ACTIVE' ? `IT-${id.slice(0, 18)}` : null,
        status,
        pinCode,
        territoryCode: T,
        mandalName,
        createdByUserId: ownerId,
      };
    };
    await db.farm.createMany({
      data: [
        farm(o1, 'Pedavegi', PINS[0]!),
        farm(o2, 'Denduluru', PINS[1]!, { category: 'BACKYARD' }),
        farm(o3, 'Pedavegi', PINS[0]!),
        farm(o1, 'Pedavegi', PINS[0]!, { status: 'DRAFT' }),
      ],
    });
  });

  afterAll(async () => {
    const db = app.diContainer.resolve('db');
    await db.farm.deleteMany({ where: { id: { in: farmIds } } });
    await db.farmOwner.deleteMany({ where: { id: { in: ownerIds } } });
    await db.pinCode.deleteMany({ where: { pinCode: { in: PINS } } });
    await db.territory.deleteMany({ where: { code: T } });
    await app.close();
  });

  it('territory tree lists the mandals of serviceable pin codes', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/internal/farms/geo/territories',
      headers: { 'x-internal-token': TOKEN },
    });
    expect(res.statusCode).toBe(200);
    const tree = res.json<{ data: { code: string; mandals: object[] }[] }>().data;
    expect(tree.find((t) => t.code === T)?.mandals).toEqual([
      { mandalKey: `${T}:Denduluru`, name: 'Denduluru' },
      { mandalKey: `${T}:Pedavegi`, name: 'Pedavegi' },
    ]);
  });

  it('counts live farms: opted-out apart, B2C only when asked, DRAFT never', async () => {
    const res = await count({ territoryCodes: [T] });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ data: object }>().data).toEqual({
      reachable: 1,
      optedOut: 1,
      byMandal: [{ mandalKey: `${T}:Pedavegi`, farms: 1 }],
    });
    const withB2c = await count({ territoryCodes: [T], includeB2c: true });
    expect(withB2c.json<{ data: { reachable: number } }>().data.reachable).toBe(2);
  });

  it('places are a union; age and production type narrow it', async () => {
    const res = await count({
      mandalKeys: [`${T}:Denduluru`],
      pinCodes: [PINS[0]],
      includeB2c: true,
      ageBands: ['AGE_60_PLUS'],
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<{ data: object }>().data).toEqual({
      reachable: 1,
      optedOut: 0,
      byMandal: [{ mandalKey: `${T}:Denduluru`, farms: 1 }],
    });
    const layers = await count({
      territoryCodes: [T],
      includeB2c: true,
      productionTypes: ['LAYER'],
    });
    expect(layers.json<{ data: object }>().data).toEqual({
      reachable: 0,
      optedOut: 0,
      byMandal: [],
    });
  });

  it('targeting: live farms of the customer with mandal, types and depots', async () => {
    const res = await app.inject({
      url: `/internal/farms/targeting/${userIds[0]!}`,
      headers: { 'x-internal-token': TOKEN },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<{ data: object }>().data).toEqual({
      ageBand: 'AGE_31_45',
      personalizedOffers: true,
      farms: [
        {
          farmId: farmIds[0],
          mandalKey: `${T}:Pedavegi`,
          pinCode: PINS[0],
          productionTypes: ['BROILER'],
          b2c: false,
          primaryNodeId: NODE,
          backupNodeId: BACKUP,
        },
      ],
    });
    const none = await app.inject({
      url: `/internal/farms/targeting/${randomUUID()}`,
      headers: { 'x-internal-token': TOKEN },
    });
    expect(none.json<{ data: object }>().data).toEqual({
      ageBand: null,
      personalizedOffers: false,
      farms: [],
    });
  });

  it('mandal nodes: primary + backup depots per mandal, none for an unknown one', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/farms/geo/mandal-nodes',
      headers: { 'x-internal-token': TOKEN },
      payload: { mandalKeys: [`${T}:Pedavegi`, `${T}:Nowhere`] },
    });
    expect(res.statusCode, res.body).toBe(200);
    const rows = res.json<{ data: { mandalKey: string; nodeIds: string[] }[] }>().data;
    expect(rows.find((r) => r.mandalKey === `${T}:Pedavegi`)?.nodeIds.sort()).toEqual(
      [NODE, BACKUP].sort(),
    );
    expect(rows.find((r) => r.mandalKey === `${T}:Nowhere`)?.nodeIds).toEqual([]);
  });

  it('needs a place and the internal token', async () => {
    expect((await count({ ageBands: ['AGE_31_45'] })).statusCode).toBe(422);
    const res = await app.inject({
      method: 'POST',
      url: '/internal/farms/audience/count',
      payload: { territoryCodes: [T] },
    });
    expect(res.statusCode).toBe(401);
  });
});
