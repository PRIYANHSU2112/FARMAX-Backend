import { randomUUID } from 'node:crypto';

import { AppError, ErrorCode, NotFoundError, ServiceUnavailableError } from '@farmx/common/errors';
import type { AuthUser } from '@farmx/common/types';
import type { EventEnvelope } from '@farmx/infra/events';
import { asValue } from 'awilix';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

import type { Grants } from '../../src/adapters/auth.js';
import type { OrderFee } from '../../src/adapters/order-client.js';
import type {
  CostingUnit,
  Handover,
  Manifest,
  PingPoint,
  StopDetail,
} from '../../src/adapters/warehouse-client.js';
import { buildApp } from '../../src/app.js';

/**
 * Integration tests against a REAL Postgres with the migrations applied (local dev DB, never Neon):
 *   LOGISTICS_IT_DATABASE_URL=postgresql://farmx:farmx@127.0.0.1:5433/farmx pnpm --filter @farmx/logistics-service test
 * Skipped when the variable is not set. Redis is an in-memory stub; the bearer token IS the user
 * id; media and warehouse clients are stubs (media deletions are recorded in `removed`).
 */
export const DB_URL = process.env.LOGISTICS_IT_DATABASE_URL;

const users = new Map<string, { user: AuthUser; grants: Grants }>();

const register = (
  userType: string,
  grants: Grants,
  roles: string[] = [],
  id = randomUUID(),
): string => {
  users.set(id, {
    user: {
      id,
      sessionId: 's',
      jti: 'j',
      userType,
      roles,
      scope: 'full',
      expiresAt: 0,
    } as unknown as AuthUser,
    grants,
  });
  return id;
};

/** Staff with GLOBAL keys and optional per-warehouse keys (and token roles, e.g. `super_admin`). */
export const staff = (
  permissions: string[],
  warehouses: Record<string, string[]> = {},
  roles: string[] = [],
) => register('INTERNAL', { permissions, warehouses }, roles);

/** A driver-app login (link it with a `dispatch.driver_changed.v1` snapshot). */
export const driverLogin = () => register('LOGISTICS_PARTNER', { permissions: [], warehouses: {} });

/** warehouse-service stub (driver app): manifests per trip, received pings, outage switch. */
export const warehouse = {
  manifests: new Map<string, Manifest>(),
  pings: [] as { driverId: string; points: PingPoint[] }[],
  down: false,
  /** Trips whose stops are still open (Back at depot → 409 OPEN_STOPS). */
  openStops: new Set<string>(),
  /** Trips the stub completed. */
  completed: [] as string[],
  /** GPS km per trip (statements); default 0. */
  distances: new Map<string, { gpsKm: number; largestGapMin: number; points: number }>(),
  /** D-80 P8: completed trips / courier parcels the costing feed returns. */
  costing: { TRIP: [] as CostingUnit[], COURIER: [] as CostingUnit[] },
  /** Shippers / loggers per trip (end of shift: return scans, unreturned count). */
  assets: new Map<string, { assetId: string; tag: string; kind: string; status: string }[]>(),
  /** Stop fakes (code 123456 is right); `mode` = how deliver answers. */
  stops: new Map<
    string,
    {
      detail: StopDetail;
      status: string;
      attempt: number;
      verified: boolean;
      mode: 'ok' | 'transient' | 'reject';
      deliveries: Handover[];
    }
  >(),
};
/** order-service stub: delivery fees by order id (D-80 P8). */
export const orderFees = new Map<string, OrderFee>();

const fakeStop = (shipmentId: string) => {
  const f = warehouse.stops.get(shipmentId);
  if (f === undefined) throw new NotFoundError('Stop');
  return f;
};
const otpState = (shipmentId: string) => {
  const f = fakeStop(shipmentId);
  return {
    shipmentId,
    status: f.status,
    attemptNo: f.attempt,
    otp:
      f.status === 'OUT_FOR_DELIVERY'
        ? {
            verified: f.verified,
            verifiedAt: f.verified ? new Date().toISOString() : null,
            locked: false,
            expired: false,
            attemptsLeft: 5,
            resendsLeft: 5,
            resendAvailableAt: new Date().toISOString(),
          }
        : null,
  };
};
const unavailable = () => Promise.reject(new ServiceUnavailableError('Warehouse is not reachable'));

/** payment-service stub: fund accounts (name with MISMATCH fails) and payouts (`mode` = answer). */
export const payments = {
  mode: 'PROCESSED' as 'PROCESSED' | 'QUEUED' | 'CREATED' | 'REFUSED',
  payouts: [] as {
    sourceRef: string;
    fundAccountId: string;
    amountPaise: number;
    payoutId: string;
  }[],
  accounts: [] as string[],
};

/** Media keys deleted through the stub. */
export const removed: string[] = [];

const memoryRedis = () => {
  const store = new Map<string, string>();
  return {
    get: (k: string) => Promise.resolve(store.get(k) ?? null),
    mget: (...keys: string[]) => Promise.resolve(keys.map((k) => store.get(k) ?? null)),
    set: (k: string, v: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(k)) return Promise.resolve(null);
      store.set(k, v);
      return Promise.resolve('OK');
    },
    del: (k: string) => Promise.resolve(Number(store.delete(k))),
    eval: () => Promise.reject(new Error('no lua in tests')),
    ping: () => Promise.resolve('PONG'),
    quit: () => Promise.resolve('OK'),
  };
};

export const buildTestApp = async (): Promise<FastifyInstance> => {
  const app = await buildApp({
    NODE_ENV: 'test',
    LOG_LEVEL: process.env.IT_LOG_LEVEL ?? 'silent',
    DATABASE_URL: DB_URL,
    DB_POOL_SIZE: '20',
    INTERNAL_SERVICE_TOKEN: 'it-internal-token-0123456789abcdef0123456789',
  });
  app.diContainer.register({
    redis: asValue(memoryRedis() as never),
    accessClient: asValue({
      grants: (userId: string) =>
        Promise.resolve(users.get(userId)?.grants ?? { permissions: [], warehouses: {} }),
    } as never),
    tokenVerifier: asValue((token: string) => {
      const u = users.get(token);
      return u === undefined ? Promise.reject(new Error('bad token')) : Promise.resolve(u.user);
    }),
    mediaClient: asValue({
      // The receipt text is the media key; the uploader is not checked here (unit-tested).
      verify: (receipt: string) => ({
        key: `private/driver/${receipt}.jpg`,
        mime: 'image/jpeg',
        size: 1000,
        fileName: `${receipt}.jpg`,
        sha256: 'a'.repeat(64),
        storedSha256: 'b'.repeat(64),
      }),
      signRead: (keys: readonly string[]) =>
        Promise.resolve(Object.fromEntries(keys.map((k) => [k, `https://signed.test/${k}`]))),
      remove: (keys: readonly string[]) => {
        removed.push(...keys);
        return Promise.resolve();
      },
    } as never),
    ifscClient: asValue({
      lookup: (code: string) =>
        Promise.resolve(
          code === 'XXXX0000000'
            ? null
            : { bank: 'State Bank of India', branch: 'Tanuku', city: 'Tanuku' },
        ),
    } as never),
    paymentClient: asValue({
      createFundAccount: (
        _driverId: string,
        account: { name: string; type: string; accountNumber?: string },
      ) => {
        const fundAccountId = randomUUID();
        payments.accounts.push(fundAccountId);
        const failed = account.name.includes('MISMATCH');
        return Promise.resolve({
          fundAccountId,
          status: failed ? 'FAILED' : 'VERIFIED',
          last4: account.accountNumber?.slice(-4) ?? null,
          vpaMasked: account.type === 'VPA' ? 'ra**@upi' : null,
          ifsc: account.type === 'VPA' ? null : 'SBIN0001234',
          nameMatch: !failed,
          failureReason: failed ? 'NAME_MISMATCH' : null,
        });
      },
      ifsc: (code: string) =>
        Promise.resolve(
          code === 'XXXX0000000'
            ? null
            : { bank: 'State Bank of India', branch: 'Tanuku', city: 'Tanuku' },
        ),
      createPayout: (input: { sourceRef: string; fundAccountId: string; amountPaise: number }) => {
        if (payments.mode === 'REFUSED')
          return Promise.reject(
            new AppError(ErrorCode.VALIDATION_ERROR, 'The fund account is not verified', 422, {
              details: { reason: 'FUND_ACCOUNT_NOT_VERIFIED' },
            }),
          );
        const prev = payments.payouts.find((p) => p.sourceRef === input.sourceRef);
        const payoutId = prev?.payoutId ?? randomUUID();
        if (prev === undefined) payments.payouts.push({ ...input, payoutId });
        return Promise.resolve({
          payoutId,
          sourceRef: input.sourceRef,
          status: payments.mode,
          statusReason: payments.mode === 'QUEUED' ? 'low_balance' : null,
          utr: payments.mode === 'PROCESSED' ? 'UTR0001' : null,
          amountPaise: input.amountPaise,
        });
      },
    } as never),
    orderClient: asValue({
      deliveryFees: (ids: string[]) =>
        Promise.resolve(ids.flatMap((id) => orderFees.get(id) ?? [])),
    } as never),
    warehouseClient: asValue({
      costing: (q: {
        kind: 'TRIP' | 'COURIER';
        since: Date;
        after: { at: string; id: string } | null;
        limit: number;
      }) => {
        const key = (u: { completedAt: string; id: string }) => `${u.completedAt}|${u.id}`;
        const from = q.after === null ? '' : `${q.after.at}|${q.after.id}`;
        return Promise.resolve(
          warehouse.costing[q.kind]
            .filter((u) => u.completedAt >= q.since.toISOString() && key(u) > from)
            .sort((a, b) => (key(a) < key(b) ? -1 : 1))
            .slice(0, q.limit),
        );
      },
      drivers: (ids: string[]) =>
        Promise.resolve(
          new Map(
            ids.map((id) => [
              id,
              {
                driverId: id,
                name: 'IT Driver',
                phone: '+919800000000',
                licenceNo: null,
                warehouse: null,
              },
            ]),
          ),
        ),
      sync: () => Promise.resolve({ items: [], nextAfter: null }),
      manifest: (_driverId: string, tripId: string) => {
        if (warehouse.down) return unavailable();
        const m = warehouse.manifests.get(tripId);
        return m === undefined ? Promise.reject(new NotFoundError('Trip')) : Promise.resolve(m);
      },
      summary: () =>
        warehouse.down
          ? unavailable()
          : Promise.resolve({ toPickUp: 2, inTransit: 1, delivered: 3, failed: 0 }),
      deliveries: () =>
        warehouse.down ? unavailable() : Promise.resolve({ items: [], nextCursor: null, limit: 3 }),
      pings: (driverId: string, points: PingPoint[]) => {
        if (warehouse.down) return unavailable();
        warehouse.pings.push({ driverId, points });
        return Promise.resolve({
          stored: points.length,
          attributed: points.length,
          dropped: 0,
          completedTripIds: [],
        });
      },
      stop: (_driverId: string, shipmentId: string) => {
        const f = fakeStop(shipmentId);
        return Promise.resolve({
          ...f.detail,
          status: f.status,
          attemptNo: f.attempt,
          otp: otpState(shipmentId).otp,
          receiver: {
            ...f.detail.receiver,
            phone: f.status === 'OUT_FOR_DELIVERY' ? '+919999911111' : null,
          },
        });
      },
      startStop: (_driverId: string, shipmentId: string) => {
        fakeStop(shipmentId).status = 'OUT_FOR_DELIVERY';
        return Promise.resolve(otpState(shipmentId));
      },
      verifyOtp: (_driverId: string, shipmentId: string, otp: string) => {
        const f = fakeStop(shipmentId);
        if (otp !== '123456' && !f.verified)
          return Promise.reject(
            new AppError(ErrorCode.VALIDATION_ERROR, 'Wrong delivery code', 422, {
              details: { reason: 'OTP_INVALID', attemptsLeft: 4 },
            }),
          );
        f.verified = true;
        return Promise.resolve(otpState(shipmentId));
      },
      resendOtp: (_driverId: string, shipmentId: string) =>
        fakeStop(shipmentId).verified
          ? Promise.reject(
              new AppError(ErrorCode.CONFLICT, 'The code is already verified', 409, {
                details: { reason: 'ALREADY_VERIFIED' },
              }),
            )
          : Promise.resolve(otpState(shipmentId)),
      deliver: (_driverId: string, shipmentId: string, h: Handover) => {
        const f = fakeStop(shipmentId);
        if (f.mode === 'transient') return unavailable();
        if (f.mode === 'reject')
          return Promise.reject(
            new AppError(ErrorCode.CONFLICT, 'On hold: do not hand over', 423, {
              details: { reason: 'ON_HOLD' },
            }),
          );
        f.deliveries.push(h);
        f.status = 'DELIVERED';
        return Promise.resolve({ status: 'DELIVERED' });
      },
      override: (_driverId: string, shipmentId: string, h: Handover) => {
        const f = fakeStop(shipmentId);
        f.deliveries.push(h);
        f.status = 'DELIVERED';
        return Promise.resolve({ status: 'DELIVERED' });
      },
      fail: (_driverId: string, shipmentId: string) => {
        fakeStop(shipmentId).status = 'DELIVERY_FAILED';
        return Promise.resolve({ status: 'DELIVERY_FAILED' });
      },
      completeTrip: (_driverId: string, tripId: string) => {
        if (warehouse.openStops.has(tripId))
          return Promise.reject(
            new AppError(ErrorCode.CONFLICT, 'Some stops are not finished yet', 409, {
              details: { reason: 'OPEN_STOPS', shipmentNos: ['SHP-1'] },
            }),
          );
        warehouse.completed.push(tripId);
        return Promise.resolve({
          tripId,
          status: 'COMPLETED',
          completedAt: new Date().toISOString(),
        });
      },
      returnScan: (_driverId: string, code: string) => {
        const a = [...warehouse.assets.values()].flat().find((x) => x.tag === code.toUpperCase());
        if (a === undefined)
          return Promise.reject(
            new AppError(ErrorCode.VALIDATION_ERROR, 'Not a FarmX shipper or logger', 422, {
              details: { reason: 'UNKNOWN_ASSET' },
            }),
          );
        if (a.status === 'RETURNED')
          return Promise.reject(
            new AppError(ErrorCode.CONFLICT, 'Already returned', 409, {
              details: { reason: 'ALREADY_RETURNED' },
            }),
          );
        a.status = 'RETURNED';
        return Promise.resolve(a);
      },
      distance: (_driverId: string, tripId: string) =>
        warehouse.down
          ? unavailable()
          : Promise.resolve(
              warehouse.distances.get(tripId) ?? { gpsKm: 0, largestGapMin: 0, points: 0 },
            ),
      tripAssets: (_driverId: string, tripId: string) => {
        if (warehouse.down) return unavailable();
        const rows = warehouse.assets.get(tripId) ?? [];
        return Promise.resolve({
          issued: rows.filter((a) => a.status === 'ISSUED').length,
          returned: rows.filter((a) => a.status === 'RETURNED').length,
          lost: 0,
          assets: rows,
        });
      },
    } as never),
  });
  await app.ready();
  return app;
};

export const call = (
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  token: string | null,
  payload?: unknown,
  headers: Record<string, string> = {},
) =>
  app.inject({
    method,
    url,
    headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...headers },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed test reads
export const data = <T = Record<string, unknown>>(res: LightMyRequestResponse) =>
  res.json<{ data: T }>().data;

export const reasonOf = (res: LightMyRequestResponse) =>
  res.json<{ error?: { details?: { reason?: string } } }>().error?.details?.reason;

/** Delivers an event through the real inbox (dedupe by event id). */
export const deliver = async (
  app: FastifyInstance,
  type: string,
  payload: unknown,
  id = randomUUID(),
) => {
  const handle = app.diContainer.resolve('eventsRuntime').handler();
  const env: EventEnvelope = {
    id,
    type,
    version: 1,
    occurredAt: new Date().toISOString(),
    source: 'warehouse-service',
    correlationId: randomUUID(),
    data: payload,
  };
  return handle(env);
};

/** Outbox rows of a type whose `data[key] === value` (newest first). */
export const outbox = async (app: FastifyInstance, type: string, key: string, value: string) => {
  const rows = await app.diContainer
    .resolve('db')
    .outboxEvent.findMany({ where: { type }, orderBy: { createdAt: 'desc' }, take: 300 });
  return rows
    .map((r) => (r.payload as { data: Record<string, unknown> }).data)
    .filter((d) => d[key] === value);
};

/** A warehouse driver snapshot (`dispatch.driver_changed.v1`). */
export const driverSnapshot = (o: {
  driverId?: string;
  userId?: string | null;
  warehouseId?: string | null;
  version?: number;
  status?: string;
}) => ({
  driverId: o.driverId ?? randomUUID(),
  userId: o.userId ?? null,
  warehouseId: o.warehouseId ?? null,
  carrierId: null,
  driverType: 'PARTNER',
  defaultVehicleId: null,
  status: o.status ?? 'ACTIVE',
  version: o.version ?? 0,
});
