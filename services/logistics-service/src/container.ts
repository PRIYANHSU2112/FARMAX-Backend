import type { Logger } from '@farmx/common/logger';
import type { TokenVerifier } from '@farmx/common/middleware';
import { type RunInTransaction, createTransactionRunner } from '@farmx/database';
import { type Database, closeDatabase, getDatabase } from '@farmx/database/client';
import { type Cache, type Redis, createCache, createCacheClient } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';
import { type AwilixContainer, asFunction, asValue, createContainer } from 'awilix';

import { AccessClient, buildTokenVerifier } from './adapters/auth.js';
import { EventsRuntime } from './adapters/events.js';
import { JobsRuntime } from './adapters/jobs.js';
import { MediaClient } from './adapters/media-client.js';
import { PiiCrypto } from './adapters/pii-crypto.js';
import { OrderClient } from './adapters/order-client.js';
import { PaymentClient } from './adapters/payment-client.js';
import { IfscClient } from './adapters/ifsc-client.js';
import { WeatherClient } from './adapters/weather-client.js';
import { WarehouseClient } from './adapters/warehouse-client.js';
import type { LogisticsConfig } from './config/index.js';

declare module '@fastify/awilix' {
  interface Cradle {
    config: Readonly<LogisticsConfig>;
    logger: Logger;
    /** The shared FarmX database (singleton pool). Repositories / services only. */
    db: Database;
    runInTransaction: RunInTransaction;
    /** redis-cache: revocation flags + RBAC cache (auth), rate limits, idempotency, caches. */
    redis: Redis;
    /** Read-through cache on redis-cache: one loader per key, fail-open (D-76 metrics). */
    cache: Cache;
    accessClient: AccessClient;
    mediaClient: MediaClient;
    warehouseClient: WarehouseClient;
    /** payment-service: fund accounts + payouts (D-67 Phase 6). */
    paymentClient: PaymentClient;
    /** order-service: delivery fees for trip costing (D-80 P8). */
    orderClient: OrderClient;
    /** Home weather card (Open-Meteo, cached per grid cell). */
    weatherClient: WeatherClient;
    /** Bank + branch names of an IFSC (driver bank form). */
    ifscClient: IfscClient;
    /** PAN / document numbers: AES-256-GCM + keyed HMAC (D-24). */
    piiCrypto: PiiCrypto;
    tokenVerifier: TokenVerifier;
    /** Outbox relay + fleet / auth event consumer (started by server.ts when EVENTS_ENABLED). */
    eventsRuntime: EventsRuntime;
    /** BullMQ jobs (started by server.ts when JOBS_ENABLED). */
    jobsRuntime: JobsRuntime;
  }
}

export interface ContainerDeps {
  config: Readonly<LogisticsConfig>;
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
      createCacheClient(cfg.REDIS_CACHE_URL, { logger: log, name: 'logistics-service-cache' }),
    )
      .singleton()
      .disposer(async (client) => {
        await client.quit();
      }),
    cache: asFunction(({ redis, logger: log }: Cradle) =>
      createCache(redis, { logger: log }),
    ).singleton(),
    accessClient: asFunction(
      (cradle: Cradle) =>
        new AccessClient({
          config: cradle.config,
          logger: cradle.logger,
          redis: () => cradle.redis,
        }),
    ).singleton(),
    mediaClient: asFunction(
      (cradle: Cradle) => new MediaClient({ config: cradle.config, logger: cradle.logger }),
    ).singleton(),
    warehouseClient: asFunction(
      (cradle: Cradle) => new WarehouseClient({ config: cradle.config, logger: cradle.logger }),
    ).singleton(),
    paymentClient: asFunction(
      (cradle: Cradle) => new PaymentClient({ config: cradle.config }),
    ).singleton(),
    orderClient: asFunction(
      (cradle: Cradle) => new OrderClient({ config: cradle.config }),
    ).singleton(),
    ifscClient: asFunction(
      (cradle: Cradle) =>
        new IfscClient({ config: cradle.config, logger: cradle.logger, redis: () => cradle.redis }),
    ).singleton(),
    weatherClient: asFunction(
      (cradle: Cradle) =>
        new WeatherClient({
          config: cradle.config,
          logger: cradle.logger,
          redis: () => cradle.redis,
        }),
    ).singleton(),
    piiCrypto: asFunction(({ config: cfg, logger: log }: Cradle) => {
      if (cfg.LOGISTICS_PII_ENC_KEY !== undefined && cfg.LOGISTICS_PII_HMAC_KEY !== undefined)
        return new PiiCrypto(cfg.LOGISTICS_PII_ENC_KEY, cfg.LOGISTICS_PII_HMAC_KEY);
      // Config makes both keys mandatory on dev / prod; local and test runs get throwaway keys.
      log.warn('LOGISTICS_PII_* keys not set: using ephemeral keys (local / test only)');
      return PiiCrypto.ephemeral();
    }).singleton(),
    tokenVerifier: asFunction((cradle: Cradle) =>
      buildTokenVerifier(cradle.config, cradle.logger, () => cradle.redis),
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
