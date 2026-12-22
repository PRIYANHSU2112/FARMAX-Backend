import type { AuthUser } from '@farmx/common/types';
import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../../src/app.js';

/**
 * Route-level guards and IDOR without a database: repositories are in-memory stubs, the bearer
 * token is the user id, grants come from the table below.
 */
const W1 = '01900000-0000-7000-8000-0000000000a1';
const W2 = '01900000-0000-7000-8000-0000000000a2';
const DRIVER_A = '01900000-0000-7000-8000-0000000000d1';
const DRIVER_B = '01900000-0000-7000-8000-0000000000d2';
const POOL_DRIVER = '01900000-0000-7000-8000-0000000000d3';
const DOC_B = '01900000-0000-7000-8000-0000000000e2';
const DOC_POOL = '01900000-0000-7000-8000-0000000000e3';

const user = (id: string, userType: string) =>
  ({
    id,
    sessionId: 's',
    jti: 'j',
    userType,
    roles: [],
    scope: 'full',
    expiresAt: 0,
  }) as unknown as AuthUser;

const USERS: Record<
  string,
  { user: AuthUser; grants: { permissions: string[]; warehouses: Record<string, string[]> } }
> = {
  'u-driver-a': {
    user: user('01900000-0000-7000-8000-0000000000f1', 'LOGISTICS_PARTNER'),
    grants: { permissions: [], warehouses: {} },
  },
  'u-unlinked': {
    user: user('01900000-0000-7000-8000-0000000000f9', 'LOGISTICS_PARTNER'),
    grants: { permissions: [], warehouses: {} },
  },
  'u-customer': {
    user: user('01900000-0000-7000-8000-0000000000fc', 'CUSTOMER'),
    grants: { permissions: [], warehouses: {} },
  },
  'u-w1': {
    user: user('01900000-0000-7000-8000-0000000000b1', 'INTERNAL'),
    grants: {
      permissions: [],
      warehouses: { [W1]: ['drivers.view', 'drivers.documents_review', 'warehouse.view'] },
    },
  },
  'u-global': {
    user: user('01900000-0000-7000-8000-0000000000b9', 'INTERNAL'),
    grants: {
      permissions: ['drivers.view', 'drivers.documents_review', 'logistics.settings_manage'],
      warehouses: {},
    },
  },
  // The same person as u-global, but the token carries super_admin (maker = checker allowed).
  'u-global-sa': {
    user: { ...user('01900000-0000-7000-8000-0000000000b9', 'INTERNAL'), roles: ['super_admin'] },
    grants: {
      permissions: ['drivers.view', 'drivers.documents_review', 'logistics.settings_manage'],
      warehouses: {},
    },
  },
};
const tokenOf = (id: string) => Object.entries(USERS).find(([, u]) => u.user.id === id)?.[0];

const profile = (driverId: string, userId: string | null, warehouseId: string | null) => ({
  driverId,
  userId,
  warehouseId,
  carrierId: null,
  driverType: 'PARTNER',
  defaultVehicleId: null,
  fleetStatus: 'ACTIVE',
  photoKey: null,
  locationConsentVersion: null,
  locationConsentAt: null,
  panMasked: null,
  aadhaarLast4: null,
  eligible: false,
  coldEligible: false,
  eligibilityReasons: ['DRIVING_LICENCE_MISSING'],
  eligibilityValidUntil: null,
  deletedAt: null,
  version: 0,
});
const PROFILES = [
  profile(DRIVER_A, USERS['u-driver-a']?.user.id ?? null, W1),
  profile(DRIVER_B, '01900000-0000-7000-8000-0000000000f2', W2),
  profile(POOL_DRIVER, null, null),
];
const doc = (id: string, ownerId: string, warehouseId: string | null, submittedBy: string) => ({
  id,
  ownerType: 'DRIVER',
  ownerId,
  warehouseId,
  docType: 'DRIVING_LICENCE',
  status: 'UNDER_REVIEW',
  numberCipher: null,
  numberKeyId: null,
  numberHash: null,
  numberMasked: 'XXXX4521',
  validUntil: new Date('2031-01-01T00:00:00.000Z'),
  mediaKey: `private/driver/${id}.jpg`,
  fileName: 'dl.jpg',
  size: 10,
  contentType: 'image/jpeg',
  sha256: null,
  storedSha256: null,
  rejectReason: null,
  submittedBy,
  submittedByType: 'STAFF',
  reviewedBy: null,
  reviewedAt: null,
  noticeDays: null,
  version: 0,
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-01T00:00:00.000Z'),
});
const DOCS = [
  doc(DOC_B, DRIVER_B, W2, '01900000-0000-7000-8000-0000000000aa'),
  doc(DOC_POOL, POOL_DRIVER, null, USERS['u-global']?.user.id ?? ''),
];

const listProfiles = vi.fn<(where: object) => Promise<unknown[]>>(() =>
  Promise.resolve(PROFILES.slice(0, 1)),
);

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgresql://test:test@localhost:5432/farmx_test',
    INTERNAL_SERVICE_TOKEN: 'it-internal-token-0123456789abcdef0123456789',
  });
  const store = new Map<string, string>();
  app.diContainer.register({
    redis: asValue({
      get: (k: string) => Promise.resolve(store.get(k) ?? null),
      set: (k: string, v: string) => {
        store.set(k, v);
        return Promise.resolve('OK');
      },
      del: (k: string) => Promise.resolve(Number(store.delete(k))),
      eval: () => Promise.reject(new Error('no lua in tests')),
      quit: () => Promise.resolve('OK'),
    } as never),
    tokenVerifier: asValue((t: string) =>
      USERS[t] === undefined
        ? Promise.reject(new Error('bad token'))
        : Promise.resolve(USERS[t].user),
    ),
    accessClient: asValue({
      grants: (id: string) =>
        Promise.resolve(USERS[tokenOf(id) ?? '']?.grants ?? { permissions: [], warehouses: {} }),
    } as never),
    runInTransaction: asValue(((fn: (tx: object) => unknown) => fn({})) as never),
    warehouseClient: asValue({
      drivers: (ids: string[]) =>
        Promise.resolve(
          new Map(
            ids.map((id) => [
              id,
              {
                driverId: id,
                name: `Driver ${id.slice(-2)}`,
                phone: '+919800000000',
                licenceNo: null,
                warehouse: null,
              },
            ]),
          ),
        ),
    } as never),
    mediaClient: asValue({
      verify: () => {
        throw new Error('media must not be reached');
      },
      signRead: (keys: string[]) =>
        Promise.resolve(Object.fromEntries(keys.map((k) => [k, `https://signed.test/${k}`]))),
      remove: () => Promise.resolve(),
    } as never),
    settingsRepository: asValue({
      find: () => Promise.resolve(null),
      all: () => Promise.resolve([]),
    } as never),
    driversRepository: asValue({
      activeByUser: (userId: string) =>
        Promise.resolve(PROFILES.find((p) => p.userId === userId) ?? null),
      profile: (id: string) => Promise.resolve(PROFILES.find((p) => p.driverId === id) ?? null),
      vehicle: () => Promise.resolve(null),
      listProfiles,
    } as never),
    documentsRepository: asValue({
      find: (id: string) => Promise.resolve(DOCS.find((d) => d.id === id) ?? null),
      ofOwners: () => Promise.resolve([]),
      supersedeVerified: () => Promise.resolve(),
      transition: () => Promise.resolve(false),
    } as never),
  });
  await app.ready();
});
afterAll(() => app.close());

const call = (method: 'GET' | 'POST' | 'PATCH', url: string, token?: string, payload?: object) =>
  app.inject({
    method,
    url,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload }),
  });
const reason = (res: { json: () => unknown }) =>
  (res.json() as { error?: { details?: { reason?: string } } }).error?.details?.reason;

describe('driver app guard', () => {
  it('401 without a token, 403 for other user types and for unlinked logins', async () => {
    expect((await call('GET', '/driver-app/me')).statusCode).toBe(401);
    expect((await call('GET', '/driver-app/me', 'u-customer')).statusCode).toBe(403);
    expect((await call('GET', '/driver-app/me', 'u-w1')).statusCode).toBe(403);
    const unlinked = await call('GET', '/driver-app/me', 'u-unlinked');
    expect(unlinked.statusCode).toBe(403);
    expect(reason(unlinked)).toBe('NOT_A_DRIVER');
  });

  it('the linked driver sees their own profile (name from the fleet master)', async () => {
    const res = await call('GET', '/driver-app/me', 'u-driver-a');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      data: {
        driverId: DRIVER_A,
        name: 'Driver d1',
        consent: { location: { requiredVersion: 1, required: true } },
      },
    });
  });

  it("another driver's document is 404 (never revealed)", async () => {
    expect((await call('GET', `/driver-app/documents/${DOC_B}`, 'u-driver-a')).statusCode).toBe(
      404,
    );
  });

  it('refuses a full Aadhaar number before touching the file', async () => {
    const res = await call('POST', '/driver-app/documents', 'u-driver-a', {
      docType: 'AADHAAR',
      number: '123412341234',
      receipt: 'abc.def',
    });
    expect(res.statusCode).toBe(422);
    expect(JSON.stringify(res.json())).toContain('Never send the Aadhaar number');
  });

  it('refuses an outdated consent version', async () => {
    const res = await call('POST', '/driver-app/consents', 'u-driver-a', {
      type: 'LOCATION_TRACKING',
      version: 9,
    });
    expect(res.statusCode).toBe(422);
    expect(reason(res)).toBe('CONSENT_VERSION_OUTDATED');
  });
});

describe('panel scope (IDOR)', () => {
  it("lists only the caller's warehouses; another warehouse is 403", async () => {
    listProfiles.mockClear();
    expect((await call('GET', '/logistics/drivers', 'u-w1')).statusCode).toBe(200);
    expect(listProfiles.mock.calls[0]?.[0]).toMatchObject({ warehouseId: { in: [W1] } });
    expect((await call('GET', `/logistics/drivers?warehouseId=${W2}`, 'u-w1')).statusCode).toBe(
      403,
    );
  });

  it('a driver or document of another warehouse or of the pool is 404 for a scoped user', async () => {
    expect((await call('GET', `/logistics/drivers/${DRIVER_B}`, 'u-w1')).statusCode).toBe(404);
    expect((await call('GET', `/logistics/drivers/${POOL_DRIVER}`, 'u-w1')).statusCode).toBe(404);
    expect((await call('GET', `/logistics/documents/${DOC_B}`, 'u-w1')).statusCode).toBe(404);
    expect((await call('GET', `/logistics/documents/${DOC_POOL}`, 'u-w1')).statusCode).toBe(404);
    expect(
      (await call('POST', `/logistics/documents/${DOC_B}/approve`, 'u-w1', { expectedVersion: 0 }))
        .statusCode,
    ).toBe(404);
    expect((await call('GET', `/logistics/drivers/${POOL_DRIVER}`, 'u-global')).statusCode).toBe(
      200,
    );
  });

  it('the admin panel needs GLOBAL grants', async () => {
    expect((await call('GET', '/admin/logistics/drivers', 'u-w1')).statusCode).toBe(403);
    expect((await call('GET', '/admin/logistics/settings', 'u-w1')).statusCode).toBe(403);
    expect((await call('GET', '/admin/logistics/drivers', 'u-global')).statusCode).toBe(200);
  });

  it('four-eyes: the uploader cannot approve their own upload', async () => {
    const res = await call('POST', `/admin/logistics/documents/${DOC_POOL}/approve`, 'u-global', {
      expectedVersion: 0,
    });
    expect(res.statusCode).toBe(403);
    expect(reason(res)).toBe('SAME_PERSON');
  });

  it('four-eyes: a super_admin may approve their own upload', async () => {
    const res = await call('POST', `/admin/logistics/documents/${DOC_POOL}/approve`, 'u-global-sa', {
      expectedVersion: 0,
    });
    // Past the four-eyes check: the stub then refuses the version write.
    expect([res.statusCode, reason(res)]).toEqual([409, 'VERSION_CONFLICT']);
  });

  it('a reviewer sees the full number only while under review (none stored here → null)', async () => {
    const res = await call('GET', `/admin/logistics/documents/${DOC_B}`, 'u-global');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      data: {
        number: null,
        canReview: true,
        fileUrl: `https://signed.test/private/driver/${DOC_B}.jpg`,
      },
    });
  });

  it('settings: a value of the wrong shape is 422 with its path', async () => {
    const res = await call('PATCH', '/admin/logistics/settings/documents', 'u-global', {
      value: { dueSoonDays: [0] },
      expectedVersion: 0,
      reason: 'Trying a bad value',
    });
    expect(res.statusCode).toBe(422);
    expect(JSON.stringify(res.json())).toContain('value.dueSoonDays.0');
  });
});
