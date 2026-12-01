import type { AuthUser } from '@farmx/common/types';
import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../../src/app.js';

const ENV = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/farmx_test',
} as NodeJS.ProcessEnv;
const caller = {
  id: '01900000-0000-7000-8000-000000000001',
  sessionId: 's',
  jti: 'j',
  userType: 'INTERNAL',
  roles: ['super_admin'],
  scope: 'full',
  expiresAt: 4_102_444_800,
} as unknown as AuthUser;
const uuid = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function build(allowed = true) {
  app = await buildApp(ENV);
  const usersRepository = {
    stats: vi.fn(() =>
      Promise.resolve([
        { status: 'ACTIVE', userType: 'CUSTOMER', count: 5 },
        { status: 'ACTIVE', userType: 'INTERNAL', count: 2 },
        { status: 'SUSPENDED', userType: 'CUSTOMER', count: 1 },
      ]),
    ),
    names: vi.fn(() =>
      Promise.resolve([
        { id: uuid(1), fullName: 'Ravi', userType: 'CUSTOMER', phone: null, employeeCode: null },
      ]),
    ),
  };
  const accessService = { hasPermission: vi.fn(() => Promise.resolve(allowed)) };
  app.diContainer.register({
    tokenVerifier: asValue(() => Promise.resolve(caller)),
    accessService: asValue(accessService as never),
    usersRepository: asValue(usersRepository as never),
  });
  const get = (url: string, headers: Record<string, string> = { authorization: 'Bearer t' }) =>
    app!.inject({ method: 'GET', url: `/admin/users${url}`, headers });
  return { get, usersRepository, accessService };
}

describe('GET /admin/users/stats', () => {
  it('counts a range of India days by status and type', async () => {
    const t = await build();
    const res = await t.get('/stats?from=2026-11-01&to=2026-11-30&userType=CUSTOMER');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      success: true,
      data: {
        from: '2026-11-01',
        to: '2026-11-30',
        total: 8,
        byStatus: { ACTIVE: 7, SUSPENDED: 1 },
        byUserType: { CUSTOMER: 6, INTERNAL: 2 },
      },
    });
    expect(t.usersRepository.stats).toHaveBeenCalledWith(
      { gte: new Date('2026-10-31T18:30:00.000Z'), lt: new Date('2026-11-30T18:30:00.000Z') },
      'CUSTOMER',
    );
    expect(t.accessService.hasPermission).toHaveBeenCalledWith(caller.id, 'users.view');
  });

  it.each([
    ['no range', ''],
    ['no end', '?from=2026-11-01'],
    ['wrong order', '?from=2026-11-30&to=2026-11-01'],
    ['more than 92 days', '?from=2026-01-01&to=2026-12-31'],
    ['bad date', '?from=2026-11-31&to=2026-12-01'],
    ['bad type', '?from=2026-11-01&to=2026-11-30&userType=ROBOT'],
  ])('422: %s', async (_, query) => {
    const t = await build();
    expect((await t.get(`/stats${query}`)).statusCode).toBe(422);
    expect(t.usersRepository.stats).not.toHaveBeenCalled();
  });

  it('401 without a token, 403 without users.view', async () => {
    const t = await build(false);
    const url = '/stats?from=2026-11-01&to=2026-11-30';
    expect((await t.get(url, {})).statusCode).toBe(401);
    expect((await t.get(url)).statusCode).toBe(403);
  });
});

describe('GET /admin/users/lookup', () => {
  it('accepts comma-separated and repeated ids', async () => {
    const t = await build();
    const res = await t.get(`/lookup?ids=${uuid(1)},${uuid(2)}&ids=${uuid(3)}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ data: [{ fullName: 'Ravi' }] });
    expect(t.usersRepository.names).toHaveBeenCalledWith([uuid(1), uuid(2), uuid(3)]);
  });

  it('1 to 100 ids, each a uuid, each once', async () => {
    const t = await build();
    const many = (n: number) => Array.from({ length: n }, (_, i) => uuid(i + 1)).join(',');
    expect((await t.get(`/lookup?ids=${many(100)}`)).statusCode).toBe(200);
    expect((await t.get(`/lookup?ids=${many(101)}`)).statusCode).toBe(422);
    expect((await t.get('/lookup')).statusCode).toBe(422);
    expect((await t.get('/lookup?ids=')).statusCode).toBe(422);
    expect((await t.get('/lookup?ids=abc')).statusCode).toBe(422);
    expect((await t.get(`/lookup?ids=${uuid(1)},${uuid(1)}`)).statusCode).toBe(422);
  });

  it('needs the same permission as the list', async () => {
    const t = await build(false);
    expect((await t.get(`/lookup?ids=${uuid(1)}`)).statusCode).toBe(403);
    expect(t.accessService.hasPermission).toHaveBeenCalledWith(caller.id, 'users.view');
    expect(t.usersRepository.names).not.toHaveBeenCalled();
  });
});
