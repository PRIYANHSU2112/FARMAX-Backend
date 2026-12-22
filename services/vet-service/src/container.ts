import type { Logger } from '@farmx/common/logger';
import type { TokenVerifier } from '@farmx/common/middleware';
import { type RunInTransaction, createTransactionRunner } from '@farmx/database';
import { type Database, closeDatabase, getDatabase } from '@farmx/database/client';
import { ConnectTokens, RealtimeHub } from '@farmx/infra/realtime';
import {
  type Cache,
  type Redis,
  createCache,
  createCacheClient,
  vetKeys,
} from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';
import { type AwilixContainer, asFunction, asValue, createContainer } from 'awilix';

import { AuthClient } from './adapters/auth-client.js';
import { AccessClient, buildTokenVerifier } from './adapters/auth.js';
import { EventsRuntime } from './adapters/events.js';
import { FarmAccess } from './adapters/farm-access.js';
import { FarmClient } from './adapters/farm-client.js';
import { InventoryClient } from './adapters/inventory-client.js';
import { JobsRuntime } from './adapters/jobs.js';
import { MediaClient } from './adapters/media-client.js';
import { OfflinePushQueue } from './adapters/offline-push.js';
import { OrderClient } from './adapters/order-client.js';
import { PaymentClient } from './adapters/payment-client.js';
import { ProductClient } from './adapters/product-client.js';
import { PoolVersion, Presence } from './adapters/pool.js';
import { RxSigner } from './adapters/signing.js';
import { type TelephonyProvider, createTelephony } from './adapters/telephony.js';
import { NotificationClient } from './adapters/notification-client.js';
import { type RtcProvider, createRtc } from './adapters/rtc.js';
import { RtcTimers } from './adapters/rtc-timers.js';
import type { VetConfig } from './config/index.js';
import { VetMetrics } from './adapters/metrics.js';

declare module '@fastify/awilix' {
  interface Cradle {
    config: Readonly<VetConfig>;
    logger: Logger;
    /** The shared FarmX database (singleton pool). Repositories / services only. */
    db: Database;
    runInTransaction: RunInTransaction;
    /** redis-cache: auth flags + RBAC cache, farm-access / pool caches, presence, rate limits. */
    redis: Redis;
    /** JSON cache with stampede protection over `redis` (the farmer vet pool). */
    cache: Cache;
    tokenVerifier: TokenVerifier;
    /** Staff grants (GLOBAL + per warehouse) from auth's cached access summary. */
    accessClient: AccessClient;
    /** auth-service internal contact (link a staff account, an applicant's verified phone). */
    authClient: AuthClient;
    farmClient: FarmClient;
    inventoryClient: InventoryClient;
    /** Farm security: may this user act for this farm? (D-63) */
    farmAccess: FarmAccess;
    /** Certificate receipts (local HMAC) and signed read URLs. */
    mediaClient: MediaClient;
    /** Version of the farmer vet pool (bumped after every committed change to it). */
    poolVersion: PoolVersion;
    /** Vet online / offline (heartbeats). */
    presence: Presence;
    /** payment-service: VET_SERVICE payment intents, cancel. */
    paymentClient: PaymentClient;
    /** order-service: internal order view (order context). */
    orderClient: OrderClient;
    /** Masked-call vendor (null = VOICE unavailable). */
    telephony: TelephonyProvider | null;
    /** D-81 in-app calls (null = RTC off: no VIDEO). */
    rtc: RtcProvider | null;
    /** Ring timeouts (BullMQ delayed jobs). */
    rtcTimers: RtcTimers;
    /** notification-service urgent push lane. */
    notificationClient: NotificationClient;
    /** BullMQ jobs (started by server.ts when JOBS_ENABLED). */
    jobsRuntime: JobsRuntime;
    /** Outbox relay + payment outcome consumer (started by server.ts when EVENTS_ENABLED). */
    eventsRuntime: EventsRuntime;
    /** Realtime rooms across replicas (Redis Stream transport by default). */
    realtimeHub: RealtimeHub;
    /** Single-use chat socket connect tokens. */
    chatTokens: ConnectTokens;
    /** Offline chat push scheduling (BullMQ delayed jobs). */
    offlinePushQueue: OfflinePushQueue;
    /** product-service clinical facts (prescriptions). */
    productClient: ProductClient;
    /** Prescription signatures + public link tokens. */
    rxSigner: RxSigner;
    /** Prometheus registry shared with the D-68 /metrics plugin (D-81 realtime metrics). */
    metrics: VetMetrics;
  }
}

export interface ContainerDeps {
  config: Readonly<VetConfig>;
  logger: Logger;
}

export function createAppContainer({ config, logger }: ContainerDeps): AwilixContainer<Cradle> {
  const container = createContainer<Cradle>({ strict: true });
  container.register({
    config: asValue(config),
    logger: asValue(logger),
    db: asFunction(({ config: cfg, logger: log }: Cradle) =>
      getDatabase({ url: cfg.DATABASE_URL, logger: log, poolSize: cfg.DB_POOL_SIZE }),
    )
      .singleton()
      .disposer(() => closeDatabase()),
    runInTransaction: asFunction(({ db }: Cradle) => createTransactionRunner(db)).singleton(),
    redis: asFunction(({ config: cfg, logger: log }: Cradle) =>
      createCacheClient(cfg.REDIS_CACHE_URL, { logger: log, name: 'vet-service-cache' }),
    )
      .singleton()
      .disposer(async (client) => {
        await client.quit();
      }),
    cache: asFunction(({ redis, logger: log }: Cradle) =>
      createCache(redis, { logger: log }),
    ).singleton(),
    tokenVerifier: asFunction((cradle: Cradle) =>
      buildTokenVerifier(cradle.config, cradle.logger, () => cradle.redis),
    ).singleton(),
    accessClient: asFunction(
      (cradle: Cradle) =>
        new AccessClient({
          config: cradle.config,
          logger: cradle.logger,
          redis: () => cradle.redis,
        }),
    ).singleton(),
    authClient: asFunction(
      (cradle: Cradle) => new AuthClient({ config: cradle.config, logger: cradle.logger }),
    ).singleton(),
    farmClient: asFunction(
      (cradle: Cradle) => new FarmClient({ config: cradle.config, logger: cradle.logger }),
    ).singleton(),
    farmAccess: asFunction(
      (cradle: Cradle) =>
        new FarmAccess({
          farmClient: cradle.farmClient,
          redis: cradle.redis,
          logger: cradle.logger,
        }),
    ).singleton(),
    mediaClient: asFunction(
      (cradle: Cradle) => new MediaClient({ config: cradle.config, logger: cradle.logger }),
    ).singleton(),
    poolVersion: asFunction(
      (cradle: Cradle) => new PoolVersion({ redis: cradle.redis, logger: cradle.logger }),
    ).singleton(),
    presence: asFunction(
      (cradle: Cradle) => new Presence({ redis: cradle.redis, logger: cradle.logger }),
    ).singleton(),
    paymentClient: asFunction(
      (cradle: Cradle) => new PaymentClient({ config: cradle.config, logger: cradle.logger }),
    ).singleton(),
    orderClient: asFunction(
      (cradle: Cradle) => new OrderClient({ config: cradle.config, logger: cradle.logger }),
    ).singleton(),
    telephony: asFunction((cradle: Cradle) => createTelephony(cradle.config)).singleton(),
    rtc: asFunction((cradle: Cradle) => createRtc(cradle.config)).singleton(),
    rtcTimers: asFunction(
      (cradle: Cradle) => new RtcTimers({ config: cradle.config, logger: cradle.logger }),
    )
      .singleton()
      .disposer((timers) => timers.close()),
    notificationClient: asFunction(
      (cradle: Cradle) => new NotificationClient({ config: cradle.config, logger: cradle.logger }),
    ).singleton(),
    realtimeHub: asFunction(
      (cradle: Cradle) =>
        new RealtimeHub({
          redis: () => cradle.redis,
          channel: vetKeys.wsStream(),
          logger: cradle.logger,
          transport: cradle.config.REALTIME_TRANSPORT,
        }),
    )
      .singleton()
      .disposer((hub) => hub.close()),
    chatTokens: asFunction(
      (cradle: Cradle) =>
        new ConnectTokens({
          redis: () => cradle.redis,
          key: vetKeys.wsToken,
          audience: 'vet-chat',
        }),
    ).singleton(),
    inventoryClient: asFunction(
      (cradle: Cradle) => new InventoryClient({ config: cradle.config, logger: cradle.logger }),
    ).singleton(),
    productClient: asFunction(
      (cradle: Cradle) => new ProductClient({ config: cradle.config, logger: cradle.logger }),
    ).singleton(),
    rxSigner: asFunction((cradle: Cradle) => new RxSigner(cradle.config)).singleton(),
    metrics: asFunction((cradle: Cradle) => new VetMetrics(cradle.config.SERVICE_NAME)).singleton(),
    offlinePushQueue: asFunction(
      (cradle: Cradle) => new OfflinePushQueue({ config: cradle.config, logger: cradle.logger }),
    ).singleton(),
    eventsRuntime: asFunction((cradle: Cradle) => new EventsRuntime(cradle))
      .singleton()
      .disposer((runtime) => runtime.stop()),
    jobsRuntime: asFunction((cradle: Cradle) => new JobsRuntime(cradle))
      .singleton()
      .disposer((runtime) => runtime.stop()),
  });
  return container;
}
