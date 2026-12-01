import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/index.js';
import {
  DEFAULT_TRUSTED_PROXY_CIDRS,
  parseCidrs,
  trustedClientIp,
} from '../../src/middleware/trusted-ip.js';

const own = parseCidrs(DEFAULT_TRUSTED_PROXY_CIDRS);
const ip = (forwarded: string | string[] | undefined, socket = '172.18.0.5') =>
  trustedClientIp(socket, forwarded, own);

describe('trustedClientIp', () => {
  it('reads the chain from the right and skips our own proxies', () => {
    expect(ip('203.0.113.9')).toBe('203.0.113.9');
    expect(ip('203.0.113.9, 10.0.0.2, 172.18.0.3')).toBe('203.0.113.9');
    expect(ip(['203.0.113.9', '10.0.0.2'])).toBe('203.0.113.9');
  });

  it('ignores whatever the client wrote further left', () => {
    expect(ip('1.2.3.4, 8.8.8.8, 203.0.113.9, 10.0.0.2')).toBe('203.0.113.9');
    expect(ip('evil, 203.0.113.9')).toBe('203.0.113.9');
  });

  it('a caller that is not our proxy cannot use the header at all', () => {
    expect(ip('1.2.3.4', '203.0.113.50')).toBe('203.0.113.50');
  });

  it('garbage stops the walk; nothing to its left is believed', () => {
    expect(ip('1.2.3.4, not-an-ip')).toBe('172.18.0.5');
    expect(ip('1.2.3.4, not-an-ip, 10.0.0.2')).toBe('10.0.0.2');
  });

  it('handles no header, IPv6 and IPv4-mapped addresses', () => {
    expect(ip(undefined)).toBe('172.18.0.5');
    expect(ip('2001:db8::7', '::1')).toBe('2001:db8::7');
    expect(ip('203.0.113.9', '::ffff:127.0.0.1')).toBe('203.0.113.9');
    expect(trustedClientIp(undefined, undefined, own)).toBe('unknown');
  });

  it('only looks at the last 20 entries', () => {
    expect(ip(['8.8.8.8', ...Array.from({ length: 30 }, () => '10.0.0.1')].join(','))).toBe(
      '10.0.0.1',
    );
  });
});

describe('config', () => {
  const ENV = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://test:test@localhost:5432/farmx_test',
  } as NodeJS.ProcessEnv;
  const SECRETS = {
    JWT_PRIVATE_KEY: 'YWJj',
    JWT_PUBLIC_KEY: 'YWJj',
    OTP_PEPPER: 'x'.repeat(32),
    MFA_ENCRYPTION_KEY: 'YWJj',
  };
  const prod = { ...ENV, ...SECRETS, NODE_ENV: 'production', APP_ENV: 'prod', SMS_PROVIDER: 'x' };

  it('refuses a bad CIDR and a bad origin at startup', () => {
    expect(() => loadConfig({ ...ENV, TRUSTED_PROXY_CIDRS: '10.0.0.0/99' })).toThrow();
    expect(() => loadConfig({ ...ENV, ADMIN_PANEL_ORIGIN: '*' })).toThrow();
    expect(() => loadConfig({ ...ENV, ADMIN_PANEL_ORIGIN: 'http://a.in/path' })).toThrow();
    expect(() => loadConfig({ ...prod, ADMIN_PANEL_ORIGIN: 'http://admin.a.in' })).toThrow();
  });

  it('accepts several exact origins; unset is allowed outside local (routes then refuse)', () => {
    expect(
      loadConfig({ ...prod, ADMIN_PANEL_ORIGIN: 'https://admin.a.in,https://b.in' })
        .ADMIN_PANEL_ORIGIN,
    ).toBe('https://admin.a.in,https://b.in');
    expect(loadConfig(prod).ADMIN_PANEL_ORIGIN).toBeUndefined();
    expect(loadConfig(ENV).ADMIN_PANEL_ORIGIN).toBe('http://localhost:5173');
  });
});
