import { NotFoundError, ValidationError } from '@farmx/common/errors';
import { describe, expect, it, vi } from 'vitest';

import { GeoService } from '../../src/features/geo/geo.service.js';
import { stateForPin } from '../../src/features/geo/pin-states.js';

const directoryPin = {
  pinCode: '534001',
  serviceable: true,
  territory: { id: 't-wg', code: 'WG' },
  districtName: 'Eluru',
  mandalName: 'Eluru',
  villages: ['Eluru'],
  primaryNode: { id: 'n1', name: 'Mother WH (Eluru)' },
  backupNode: null,
  deliveryPromise: 'Same-day delivery',
};

const build = () => {
  const geoRepository = {
    findPin: vi.fn((pin: string) => Promise.resolve(pin === '534001' ? directoryPin : null)),
    ensureTerritory: vi.fn((t: { code: string; name: string; stateCode: string }) =>
      Promise.resolve({ id: `t-${t.code}`, ...t, districtName: t.name, isActive: true }),
    ),
  };
  const cache = {
    getOrSet: vi.fn((_k: string, _ttl: number, fn: () => Promise<unknown>) => fn()),
  };
  const service = new GeoService({ geoRepository, cache } as never);
  return { service, geoRepository };
};

describe('stateForPin', () => {
  it.each([
    ['462022', 'MP'],
    ['110001', 'DL'],
    ['400001', 'MH'],
    ['500001', 'TG'],
    ['534001', 'AP'],
    ['605001', 'PY'],
    ['403001', 'GA'],
    ['560001', 'KA'],
    ['751001', 'OD'],
  ])('%s → %s', (pin, code) => {
    expect(stateForPin(pin)?.code).toBe(code);
  });

  it('rejects malformed pins and unused ranges', () => {
    expect(stateForPin('062022')).toBeNull();
    expect(stateForPin('46202')).toBeNull();
    expect(stateForPin('990001')).toBeNull();
  });
});

describe('GeoService — pins outside the delivery directory', () => {
  it('keeps directory pins as they are', async () => {
    const { service, geoRepository } = build();
    await expect(service.resolveRegistrationPin('534001')).resolves.toBe(directoryPin);
    expect(geoRepository.ensureTerritory).not.toHaveBeenCalled();
  });

  it('registers any valid Indian pin in its state territory, not serviceable', async () => {
    const { service, geoRepository } = build();
    const pin = await service.resolveRegistrationPin('462022', 'Bhopal');
    expect(pin).toMatchObject({
      pinCode: '462022',
      serviceable: false,
      territory: { id: 't-MP', code: 'MP' },
      districtName: 'Bhopal',
      primaryNode: null,
      backupNode: null,
      deliveryPromise: null,
    });
    expect(geoRepository.ensureTerritory).toHaveBeenCalledWith({
      code: 'MP',
      name: 'Madhya Pradesh',
      districtName: 'Madhya Pradesh',
      stateCode: 'MP',
    });
  });

  it('falls back to the state name when no district is sent, and caches the territory', async () => {
    const { service, geoRepository } = build();
    expect((await service.resolveRegistrationPin('462001')).districtName).toBe('Madhya Pradesh');
    await service.resolveRegistrationPin('462022');
    expect(geoRepository.ensureTerritory).toHaveBeenCalledTimes(1);
  });

  it('422 for a range no state uses', async () => {
    const { service } = build();
    await expect(service.resolveRegistrationPin('990001')).rejects.toBeInstanceOf(ValidationError);
  });

  it('lookup returns serviceable:false for outside pins and 404 only for unused ranges', async () => {
    const { service } = build();
    await expect(service.lookupPin('110001')).resolves.toMatchObject({
      serviceable: false,
      territory: { code: 'DL' },
    });
    await expect(service.lookupPin('990001')).rejects.toBeInstanceOf(NotFoundError);
  });
});
