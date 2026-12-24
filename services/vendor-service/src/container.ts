import type { Logger } from '@farmx/common/logger';
import type { TokenVerifier } from '@farmx/common/middleware';
import { type RunInTransaction, createTransactionRunner } from '@farmx/database';
import { type Database, closeDatabase, getDatabase } from '@farmx/database/client';
import { type Redis, createCacheClient } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';
import { type AwilixContainer, asFunction, asValue, createContainer } from 'awilix';

import { AccountingClient } from './adapters/accounting-client.js';
import { AccessClient, buildTokenVerifier } from './adapters/auth.js';
import { EventsRuntime } from './adapters/events.js';
import { JobsRuntime } from './adapters/jobs.js';
import { PayeeCipher } from './adapters/payee-cipher.js';
import { createVendorTransactionRunner } from './adapters/transaction.js';
import { MediaFiles } from './adapters/media.js';
import { Upstreams } from './adapters/upstreams.js';
import { WarehouseClient } from './adapters/warehouse-client.js';
import type { VendorConfig } from './config/index.js';

declare module '@fastify/awilix' {
  interface Cradle {
    config: Readonly<VendorConfig>;
    logger: Logger;
    /** The shared FarmX database (singleton pool). Repositories only. */
    db: Database;
    runInTransaction: RunInTransaction;
    /** redis-cache: RBAC cache (auth), rate limits, idempotency, KPI cache. */
    redis: Redis;
    accessClient: AccessClient;
    tokenVerifier: TokenVerifier;
    /** warehouse-service internal reads (title events, vendor master). */
    warehouseClient: WarehouseClient;
    /** D-79: warehouse / ads / auth / catalog / farm internal routes (sagas, master data, backfill). */
    upstreams: Upstreams;
    mediaFiles: MediaFiles;
    /** D-84: the TDS rule in force (accounting-service). */
    accountingClient: AccountingClient;
    /** Vendor payout account cipher (VENDOR_PAYEE_KEYS, VENDOR_PAYEE_KID). */
    payeeCipher: PayeeCipher;
    /** Outbox relay + warehouse-event consumer (server.ts starts it when EVENTS_ENABLED). */
    eventsRuntime: EventsRuntime;
    /** BullMQ pricing jobs, the 15-min sweeper and the daily run (server.ts starts it when JOBS_ENABLED). */
    jobsRuntime: JobsRuntime;
  }
}

export interface ContainerDeps {
  config: Readonly<VendorConfig>;
  logger: Logger;
}

export function createAppContainer({ config, logger }: ContainerDeps): AwilixContainer<Cradle> {
  const container = createContainer<Cradle>({ strict: true });

  container.register({
    config: asValue(config),
    logger: asValue(logger),
    db: asFunction(({ config: cfg, logger: log }: Cradle) => getDatabase({ url: cfg.DATABASE_URL, logger: log, poolSize: cfg.DB_POOL_SIZE }))
      .singleton()
      .disposer(() => closeDatabase()),
    runInTransaction: asFunction(({ db }: Cradle) => createVendorTransactionRunner(createTransactionRunner(db))).singleton(),
    redis: asFunction(({ config: cfg, logger: log }: Cradle) => createCacheClient(cfg.REDIS_CACHE_URL, { logger: log, name: 'vendor-service-cache' }))
      .singleton()
      .disposer(async (client) => {
        await client.quit();
      }),
    accessClient: asFunction((cradle: Cradle) => new AccessClient({ config: cradle.config, logger: cradle.logger, redis: () => cradle.redis })).singleton(),
    tokenVerifier: asFunction((cradle: Cradle) => buildTokenVerifier(cradle.config, cradle.logger, () => cradle.redis)).singleton(),
    warehouseClient: asFunction((cradle: Cradle) => new WarehouseClient({ config: cradle.config, logger: cradle.logger })).singleton(),
    upstreams: asFunction((cradle: Cradle) => new Upstreams({ config: cradle.config, logger: cradle.logger })).singleton(),
    mediaFiles: asFunction((cradle: Cradle) => new MediaFiles({ config: cradle.config, logger: cradle.logger })).singleton(),
    accountingClient: asFunction((cradle: Cradle) => new AccountingClient({ config: cradle.config, logger: cradle.logger })).singleton(),
    payeeCipher: asFunction(({ config: cfg }: Cradle) => new PayeeCipher(cfg.VENDOR_PAYEE_KEYS, cfg.VENDOR_PAYEE_KID)).singleton(),
    jobsRuntime: asFunction((cradle: Cradle) => new JobsRuntime(cradle))
      .singleton()
      .disposer((runtime) => runtime.stop()),
    eventsRuntime: asFunction((cradle: Cradle) => new EventsRuntime(cradle))
      .singleton()
      .disposer((runtime) => runtime.stop()),
  });

  return container;
}
