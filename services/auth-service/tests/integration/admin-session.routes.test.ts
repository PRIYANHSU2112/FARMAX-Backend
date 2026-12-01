import { UnauthorizedError } from '@farmx/common/errors';
import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../../src/app.js';
import { FakeRedis } from '../helpers/fake-redis.js';

const PANEL = 'http://localhost:5173';
const ENV = {
  NODE_ENV: 'test',
  APP_ENV: 'local',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/farmx_test',
} as NodeJS.ProcessEnv;
const WEB = { origin: PANEL, 'x-farmx-admin': '1' };
const CREDENTIALS = { identifier: 'admin@farmx.in', password: 'secret-pass' };
const RT = 'hT4sV1n2b7Qe0Zx3YkPq8mRf6WcJ9uLd5aGo1sNtE2y';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function build(env: NodeJS.ProcessEnv = {}) {
  app = await buildApp({ ...ENV, ...env });
  const real = app.diContainer.resolve('tokensService');
  const issue = (userType: 'INTERNAL' | 'VENDOR' = 'INTERNAL') =>
    real.issueAccessToken({ userId: 'u1', sessionId: 's1', userType, roles: [], scope: 'full' })
      .accessToken;
  const tokens = (userType: 'INTERNAL' | 'VENDOR' = 'INTERNAL') => ({
    status: 'authenticated' as const,
    tokenType: 'Bearer' as const,
    accessToken: issue(userType),
    expiresIn: 900,
    refreshToken: RT,
    refreshExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    user: { id: 'u1', userType, fullName: 'A', roles: [], mustChangePassword: false },
  });
  const authService = {
    adminLogin: vi.fn((): Promise<unknown> => Promise.resolve(tokens())),
    verifyMfa: vi.fn((): Promise<unknown> => Promise.resolve(tokens())),
    refresh: vi.fn((): Promise<unknown> => Promise.resolve(tokens())),
    logout: vi.fn(() => Promise.resolve()),
  };
  app.diContainer.register({
    redis: asValue(new FakeRedis() as never),
    authService: asValue(authService as never),
  });
  const call = (
    method: 'POST' | 'DELETE',
    path: string,
    headers: Record<string, string> = WEB,
    payload?: object,
  ) =>
    app!.inject({
      method,
      url: `/auth/admin/session${path}`,
      headers,
      ...(payload === undefined ? {} : { payload }),
    });
  return { app, authService, call, issue, tokens };
}
const cookieOf = (res: { headers: Record<string, string | string[] | number | undefined> }) =>
  [res.headers['set-cookie'] ?? ''].flat().join('; ');

describe('sign-in', () => {
  it('sets the HttpOnly cookie and never returns the refresh token', async () => {
    const t = await build();
    const res = await t.call('POST', '', WEB, CREDENTIALS);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(RT);
    expect(res.json<{ data: object }>().data).toMatchObject({
      status: 'authenticated',
      expiresIn: 900,
      user: { userType: 'INTERNAL' },
    });
    expect(res.json<{ data: object }>().data).not.toHaveProperty('refreshToken');
    expect(res.headers['cache-control']).toBe('no-store');
    const cookie = cookieOf(res);
    expect(cookie).toContain(`farmx_admin_rt=${RT}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/v1/auth/auth/admin/session');
    expect(cookie).not.toContain('Domain');
    const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)?.[1]);
    expect(maxAge).toBeGreaterThan(3590);
    expect(maxAge).toBeLessThanOrEqual(3600);
  });

  it('outside local the cookie is Secure with the __Secure- prefix', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const keys = generateKeyPairSync('ed25519');
    const b64 = (pem: string | Buffer) => Buffer.from(pem).toString('base64');
    const t = await build({
      APP_ENV: 'dev',
      ADMIN_PANEL_ORIGIN: 'https://admin.farmx.test',
      JWT_PRIVATE_KEY: b64(keys.privateKey.export({ type: 'pkcs8', format: 'pem' })),
      JWT_PUBLIC_KEY: b64(keys.publicKey.export({ type: 'spki', format: 'pem' })),
      OTP_PEPPER: 'x'.repeat(32),
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
    });
    const web = { ...WEB, origin: 'https://admin.farmx.test' };
    const cookie = cookieOf(await t.call('POST', '', web, CREDENTIALS));
    expect(cookie.startsWith(`__Secure-farmx_admin_rt=${RT}; `)).toBe(true);
    expect(cookie).toContain('; Secure');
  });

  it('passes the MFA challenge and the enrolment answer through without a cookie', async () => {
    const t = await build();
    t.authService.adminLogin.mockResolvedValueOnce({
      status: 'mfa_required',
      challengeId: 'c'.repeat(32),
      methods: ['totp'],
      expiresIn: 300,
    });
    const mfa = await t.call('POST', '', WEB, CREDENTIALS);
    expect(mfa.json()).toMatchObject({ data: { status: 'mfa_required' } });
    expect(mfa.headers['set-cookie']).toBeUndefined();
    t.authService.adminLogin.mockResolvedValueOnce({
      status: 'mfa_enrollment_required',
      tokenType: 'Bearer',
      accessToken: t.issue(),
      expiresIn: 600,
      user: t.tokens().user,
    });
    const enrol = await t.call('POST', '', WEB, CREDENTIALS);
    expect(enrol.json()).toMatchObject({ data: { status: 'mfa_enrollment_required' } });
    expect(enrol.headers['set-cookie']).toBeUndefined();
  });

  it('someone who is not staff is signed out again and refused', async () => {
    const t = await build();
    t.authService.adminLogin.mockResolvedValueOnce(t.tokens('VENDOR'));
    const res = await t.call('POST', '', WEB, CREDENTIALS);
    expect(res.statusCode).toBe(403);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(t.authService.logout).toHaveBeenCalledTimes(1);
    t.authService.verifyMfa.mockResolvedValueOnce(t.tokens('VENDOR'));
    const mfa = await t.call('POST', '/mfa', WEB, { challengeId: 'c'.repeat(32), code: '123456' });
    expect(mfa.statusCode).toBe(403);
    expect(t.authService.logout).toHaveBeenCalledTimes(2);
  });

  it('MFA step sets the cookie; a bad body is 422', async () => {
    const t = await build();
    const res = await t.call('POST', '/mfa', WEB, { challengeId: 'c'.repeat(32), code: '123456' });
    expect(res.statusCode).toBe(200);
    expect(cookieOf(res)).toContain(RT);
    expect((await t.call('POST', '', WEB, { identifier: 'x' })).statusCode).toBe(422);
  });
});

describe('CSRF guard', () => {
  it.each([
    ['no header', { origin: PANEL }],
    ['wrong header', { origin: PANEL, 'x-farmx-admin': 'yes' }],
    ['no origin', { 'x-farmx-admin': '1' }],
    ['foreign origin', { origin: 'https://evil.test', 'x-farmx-admin': '1' }],
    ['look-alike origin', { origin: `${PANEL}.evil.test`, 'x-farmx-admin': '1' }],
    ['other port', { origin: 'http://localhost:5174', 'x-farmx-admin': '1' }],
    ['null origin', { origin: 'null', 'x-farmx-admin': '1' }],
    [
      'matching Host is not enough',
      { origin: 'https://evil.test', host: 'evil.test', 'x-farmx-admin': '1' },
    ],
  ])('refuses: %s', async (_, headers) => {
    const t = await build();
    for (const [method, path, body] of [
      ['POST', '', CREDENTIALS],
      ['POST', '/mfa', { challengeId: 'c'.repeat(32), code: '123456' }],
      ['POST', '/refresh', undefined],
      ['DELETE', '', undefined],
    ] as const) {
      const res = await t.call(method, path, headers, body);
      expect(res.statusCode).toBe(403);
    }
    expect(t.authService.adminLogin).not.toHaveBeenCalled();
    expect(t.authService.refresh).not.toHaveBeenCalled();
  });

  it('accepts any origin of the list, nothing when the list is empty', async () => {
    const t = await build({ ADMIN_PANEL_ORIGIN: 'https://a.test, https://b.test' });
    for (const origin of ['https://a.test', 'https://b.test'])
      expect((await t.call('POST', '', { ...WEB, origin }, CREDENTIALS)).statusCode).toBe(200);
    expect((await t.call('POST', '', WEB, CREDENTIALS)).statusCode).toBe(403);
  });
});

describe('refresh', () => {
  const cookie = (value: string) => ({ ...WEB, cookie: `a=1; farmx_admin_rt=${value}; b=2` });

  it('reads the cookie, rotates it and hides it', async () => {
    const t = await build();
    const res = await t.call('POST', '/refresh', cookie(RT));
    expect(res.statusCode).toBe(200);
    expect(t.authService.refresh).toHaveBeenCalledWith(RT, expect.anything(), { retryLost: true });
    expect(cookieOf(res)).toContain(`farmx_admin_rt=${RT}`);
    expect(res.body).not.toContain(RT);
  });

  it('401 without a cookie, with an empty one, or with two of them', async () => {
    const t = await build();
    expect((await t.call('POST', '/refresh')).statusCode).toBe(401);
    expect((await t.call('POST', '/refresh', cookie(''))).statusCode).toBe(401);
    expect(
      (await t.call('POST', '/refresh', { ...WEB, cookie: 'farmx_admin_rt=a; farmx_admin_rt=b' }))
        .statusCode,
    ).toBe(401);
    expect(t.authService.refresh).not.toHaveBeenCalled();
  });

  it('a refused refresh never deletes the cookie (another tab may have a newer one)', async () => {
    const t = await build();
    t.authService.refresh.mockRejectedValueOnce(new UnauthorizedError('Invalid refresh token'));
    const res = await t.call('POST', '/refresh', cookie(RT));
    expect(res.statusCode).toBe(401);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('a refresh token of another user type is refused and its session ended', async () => {
    const t = await build();
    t.authService.refresh.mockResolvedValueOnce(t.tokens('VENDOR'));
    expect((await t.call('POST', '/refresh', cookie(RT))).statusCode).toBe(403);
    expect(t.authService.logout).toHaveBeenCalledTimes(1);
  });
});

describe('sign-out', () => {
  it('ends the session and deletes the cookie', async () => {
    const t = await build();
    const res = await t.call('DELETE', '', { ...WEB, authorization: `Bearer ${t.issue()}` });
    expect(res.statusCode).toBe(204);
    expect(t.authService.logout).toHaveBeenCalledTimes(1);
    expect(cookieOf(res)).toContain('farmx_admin_rt=;');
    expect(cookieOf(res)).toContain('Max-Age=0');
    expect((await t.call('DELETE', '')).statusCode).toBe(401);
  });
});

describe('rate limit by trusted client IP', () => {
  it('a faked X-Forwarded-For does not give a new budget; a real new client does', async () => {
    const t = await build();
    const attempt = (n: number, client: string) =>
      t.call(
        'POST',
        '',
        // The gateway appends the real caller at the end; the client writes whatever it likes first.
        { ...WEB, 'x-forwarded-for': `9.9.9.${String(n)}, ${client}` },
        { ...CREDENTIALS, identifier: `user${String(n)}@farmx.in` },
      );
    for (let n = 0; n < 30; n++) expect((await attempt(n, '203.0.113.9')).statusCode).toBe(200);
    const blocked = await attempt(31, '203.0.113.9');
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await attempt(32, '203.0.113.10')).statusCode).toBe(200);
  });

  it('10 attempts per identifier, whatever the IP', async () => {
    const t = await build();
    const attempt = (n: number) =>
      t.call('POST', '', { ...WEB, 'x-forwarded-for': `203.0.113.${String(n)}` }, CREDENTIALS);
    for (let n = 0; n < 10; n++) expect((await attempt(n)).statusCode).toBe(200);
    expect((await attempt(11)).statusCode).toBe(429);
  });

  it('the session and the audit trail get the trusted IP', async () => {
    const t = await build();
    await t.call('POST', '', { ...WEB, 'x-forwarded-for': '9.9.9.9, 203.0.113.9' }, CREDENTIALS);
    expect(t.authService.adminLogin).toHaveBeenCalledWith(
      CREDENTIALS.identifier,
      CREDENTIALS.password,
      expect.objectContaining({ ip: '203.0.113.9' }),
    );
  });
});
