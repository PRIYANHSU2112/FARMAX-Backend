import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/index.js';

const base = { NODE_ENV: 'test', DATABASE_URL: 'postgresql://farmx@127.0.0.1:5434/farmx' };
const SECRET = 'a313da25f7c908c92e27fed19352ae772908db732533e9d4ab031f4f061cd097';

describe('ADS_SERVE_KEYS boot check (a bad value must stop the boot with a clear message)', () => {
  it('outside prod, defaults to a dev key', () => {
    expect(loadConfig(base)).toMatchObject({ ADS_SERVE_KID: 'dev', DB_POOL_SIZE: 5 });
  });

  it('accepts a rotation list whose signing kid is listed', () => {
    const config = loadConfig({
      ...base,
      ADS_SERVE_KEYS: `ads-serve-2027:${SECRET},ads-serve-2026:${SECRET}`,
      ADS_SERVE_KID: 'ads-serve-2027',
    });
    expect(config.ADS_SERVE_KID).toBe('ads-serve-2027');
  });

  it.each([
    [
      'a pair without a colon',
      { ADS_SERVE_KEYS: `ads-serve-2026=${SECRET}` },
      /ADS_SERVE_KEYS must be/,
    ],
    ['a short secret', { ADS_SERVE_KEYS: 'ads-serve-2026:short' }, /ADS_SERVE_KEYS must be/],
    [
      'a signing kid that is not listed',
      { ADS_SERVE_KEYS: `ads-serve-2026:${SECRET}`, ADS_SERVE_KID: 'ads-serve-2027' },
      /ADS_SERVE_KID "ads-serve-2027" is not one of the ADS_SERVE_KEYS kids/,
    ],
    [
      'a repeated kid',
      { ADS_SERVE_KEYS: `k1:${SECRET},k1:${SECRET}`, ADS_SERVE_KID: 'k1' },
      /ADS_SERVE_KEYS repeats a kid/,
    ],
  ])('refuses %s', (_label, env, message) => {
    expect(() => loadConfig({ ...base, ...env })).toThrow(message);
  });

  it('is required in prod', () => {
    expect(() => loadConfig({ ...base, APP_ENV: 'prod', JWT_PUBLIC_KEY: 'AAAA' })).toThrow(
      /ADS_SERVE_KEYS/,
    );
  });
});
