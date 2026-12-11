import { describe, expect, it } from 'vitest';

import { AUTH_EVENTS, EVENT_TYPE_PATTERN } from '../index.js';

describe('auth event contracts', () => {
  it('uses <aggregate>.<event>.v<N> routing keys', () => {
    for (const type of Object.values(AUTH_EVENTS)) expect(type).toMatch(EVENT_TYPE_PATTERN);
  });

  it('has unique routing keys', () => {
    const types = Object.values(AUTH_EVENTS);
    expect(new Set(types).size).toBe(types.length);
  });

  it('rejects malformed routing keys', () => {
    for (const bad of ['user.registered', 'User.Registered.v1', 'user.registered.v0', 'a.b.c.v1']) {
      expect(bad).not.toMatch(EVENT_TYPE_PATTERN);
    }
  });
});

describe('warehouse event contracts (D-56)', () => {
  it('uses unique <aggregate>.<event>.v<N> routing keys', async () => {
    const { WAREHOUSE_EVENTS } = await import('../index.js');
    const types = Object.values(WAREHOUSE_EVENTS);
    for (const type of types) expect(type).toMatch(EVENT_TYPE_PATTERN);
    expect(new Set(types).size).toBe(types.length);
  });
});

describe('vendor event contracts (D-77)', () => {
  it('uses unique <aggregate>.<event>.v<N> routing keys', async () => {
    const { VENDOR_EVENTS } = await import('../index.js');
    const types = Object.values(VENDOR_EVENTS);
    for (const type of types) expect(type).toMatch(EVENT_TYPE_PATTERN);
    expect(new Set(types).size).toBe(types.length);
  });
});
