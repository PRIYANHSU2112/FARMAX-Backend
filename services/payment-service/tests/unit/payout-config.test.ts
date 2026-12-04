import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/index.js';

const prod = {
  APP_ENV: 'prod',
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://x:x@127.0.0.1:1/x',
  JWT_PUBLIC_KEY: Buffer.from('test-public-key').toString('base64'),
  RAZORPAY_KEY_ID: 'rzp_live_x123456',
  RAZORPAY_KEY_SECRET: 'secret-123456',
  RAZORPAY_WEBHOOK_SECRET: 'webhook-123456',
};

describe('payout provider config (D-67 manual payouts)', () => {
  it('prod defaults to off: payment-service runs without RazorpayX payout keys', () => {
    expect(loadConfig(prod).PAYOUT_PROVIDER).toBe('off');
  });

  it('prod refuses the mock; razorpayx needs a numeric business account', () => {
    expect(() => loadConfig({ ...prod, PAYOUT_PROVIDER: 'mock' })).toThrow(/not allowed/);
    const x = { ...prod, PAYOUT_PROVIDER: 'razorpayx', RAZORPAYX_WEBHOOK_SECRET: 'hook-123456' };
    expect(loadConfig({ ...x, RAZORPAYX_ACCOUNT_NUMBER: '2323230012345678' }).PAYOUT_PROVIDER).toBe(
      'razorpayx',
    );
    expect(() => loadConfig({ ...x, RAZORPAYX_ACCOUNT_NUMBER: 'dddddd' })).toThrow();
  });

  it('outside prod the mock is the default', () => {
    expect(loadConfig({ ...prod, APP_ENV: 'dev' }).PAYOUT_PROVIDER).toBe('mock');
  });
});
