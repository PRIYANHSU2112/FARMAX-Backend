import type { Logger } from '@farmx/common/logger';
import type { TokenVerifier } from '@farmx/common/middleware';
import { type RunInTransaction, createTransactionRunner } from '@farmx/database';
import { type Database, closeDatabase, getDatabase } from '@farmx/database/client';
import { type Cache, type Redis, createCache, createCacheClient } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';
import { type AwilixContainer, asFunction, asValue, createContainer } from 'awilix';

import { AccessClient, buildTokenVerifier } from './adapters/auth.js';
import { type Embedder, OpenAiEmbedder } from './adapters/embedder.js';
import type { LlmClient } from './adapters/llm.js';
import { AnthropicLlm } from './adapters/llm-anthropic.js';
import { OpenAiLlm } from './adapters/llm-openai.js';
import { EventsRuntime } from './adapters/events.js';
import { Metrics } from './adapters/metrics.js';
import { OpenSearch } from './adapters/opensearch.js';
import { AppApi, OwnerClient } from './adapters/owners.js';
import type { SearchConfig } from './config/index.js';

declare module '@fastify/awilix' {
  interface Cradle {
    config: Readonly<SearchConfig>;
    logger: Logger;
    /** The shared FarmX database (singleton pool). Repositories only. */
    db: Database;
    runInTransaction: RunInTransaction;
    /** redis-cache: revocation flags + RBAC cache (auth), rate limits, query vectors, suggest. */
    redis: Redis;
    /** Read-through cache on redis-cache: one loader per key, fail-open (D-76 metrics). */
    cache: Cache;
    accessClient: AccessClient;
    tokenVerifier: TokenVerifier;
    openSearch: OpenSearch;
    /** OpenAI embeddings (always OpenAI, D-66). */
    embedder: Embedder;
    /** Owner services' `/internal/…/search-docs` + product variant facts. */
    ownerClient: OwnerClient;
    /** Customer APIs called as the signed-in user (D-70 assistant tools). */
    appApi: AppApi;
    /** The assistant's LLM (AI_PROVIDER: Anthropic SDK or OpenAI). */
    llm: LlmClient;
    metrics: Metrics;
    /** Event consumer (started by server.ts when EVENTS_ENABLED). */
    eventsRuntime: EventsRuntime;
  }
}

export interface ContainerDeps {
  config: Readonly<SearchConfig>;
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
      createCacheClient(cfg.REDIS_CACHE_URL, { logger: log, name: 'search-service-cache' }),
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
    tokenVerifier: asFunction((cradle: Cradle) =>
      buildTokenVerifier(cradle.config, cradle.logger, () => cradle.redis),
    ).singleton(),
    openSearch: asFunction(
      ({ config: cfg }: Cradle) => new OpenSearch({ config: cfg }),
    ).singleton(),
    embedder: asFunction(
      ({ config: cfg }: Cradle) => new OpenAiEmbedder({ config: cfg }),
    ).singleton(),
    ownerClient: asFunction(
      ({ config: cfg }: Cradle) => new OwnerClient({ config: cfg }),
    ).singleton(),
    appApi: asFunction(({ config: cfg }: Cradle) => new AppApi({ config: cfg })).singleton(),
    llm: asFunction(({ config: cfg }: Cradle): LlmClient =>
      cfg.AI_PROVIDER === 'openai'
        ? new OpenAiLlm({ config: cfg })
        : new AnthropicLlm({ config: cfg }),
    ).singleton(),
    metrics: asFunction(({ config: cfg }: Cradle) => new Metrics(cfg.SERVICE_NAME)).singleton(),
    eventsRuntime: asFunction((cradle: Cradle) => new EventsRuntime(cradle))
      .singleton()
      .disposer((runtime) => runtime.stop()),
  });
  return container;
}

// the tem line not use for
