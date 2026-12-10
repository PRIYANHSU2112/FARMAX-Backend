import { type BaseConfig, Joi, createConfig } from '@farmx/common/config';

/** search-service settings (D-66): infrastructure, owner services, OpenSearch, OpenAI embeddings. */
export interface SearchConfig extends BaseConfig {
  /** The ONE shared FarmX database URL (root .env). */
  DATABASE_URL: string;
  DB_POOL_SIZE: number;
  /** redis-cache: revocation flags + RBAC cache (auth), rate limits, query vectors, suggest. */
  REDIS_CACHE_URL: string;
  DOCS_ENABLED?: boolean;
  /** Access tokens are verified with auth-service's PUBLIC key. */
  JWT_PUBLIC_KEY?: string;
  JWT_KEY_ID: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
  /** auth-service: permission-cache fallback. */
  AUTH_SERVICE_URL: string;
  /** Owners of the indexed data (`/internal/…/search-docs`). */
  PRODUCT_SERVICE_URL: string;
  ORDER_SERVICE_URL: string;
  WAREHOUSE_SERVICE_URL: string;
  VET_SERVICE_URL: string;
  /** Shared service-to-service token (≥ 32 chars). Unset → hydration calls fail (tasks back off). */
  INTERNAL_SERVICE_TOKEN?: string;
  RABBITMQ_URL: string;
  /** Event consumer (off in tests). */
  EVENTS_ENABLED: boolean;
  /** Index worker, reindex loop and retention job (off in tests). */
  WORKER_ENABLED: boolean;
  /** OpenSearch 3.x (security plugin off; internal network only). */
  OPENSEARCH_URL: string;
  /** Unset → keyword-only search; vectors fill in on the next reindex. */
  OPENAI_API_KEY?: string;
  OPENAI_EMBEDDING_MODEL: string;
  EMBEDDING_DIMENSIONS: number;
  /** Query-embedding budget per search; over it → keyword fallback (`meta.degraded`). */
  EMBED_TIMEOUT_MS: number;
  /** D-70 farmer assistant. false = kill switch (503 ASSISTANT_DISABLED). */
  ASSISTANT_ENABLED: boolean;
  /** Which LLM answers (embeddings stay OpenAI either way). */
  AI_PROVIDER: 'anthropic' | 'openai';
  /** Unset (anthropic) → the assistant answers 503 ASSISTANT_DISABLED. */
  ANTHROPIC_API_KEY?: string;
  /** Only for an API key not scoped to a workspace: sent as `anthropic-workspace-id`. */
  ANTHROPIC_WORKSPACE_ID?: string;
  /** Anthropic model id (default claude-opus-5-5; claude-haiku-5-5 is ~1/40 the cost). */
  ASSISTANT_MODEL: string;
  ASSISTANT_EFFORT: 'low' | 'medium' | 'high';
  /** OpenAI chat model (required when AI_PROVIDER=openai). */
  OPENAI_CHAT_MODEL?: string;
  ASSISTANT_NAME: string;
  /** Messages per user per 24 h. */
  ASSISTANT_DAILY_LIMIT: number;
  /** Whole-turn deadline; must stay below the 60 s turn lease. */
  ASSISTANT_TURN_MS: number;
}

const offInTests = (parent: { NODE_ENV?: string }) => parent.NODE_ENV !== 'test';
const http = (fallback: string) =>
  Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default(fallback);

const schema = Joi.object<SearchConfig>({
  DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),
  DB_POOL_SIZE: Joi.number().integer().min(1).max(50).default(10),
  REDIS_CACHE_URL: Joi.string()
    .uri({ scheme: ['redis', 'rediss'] })
    .default('redis://localhost:6379'),
  DOCS_ENABLED: Joi.boolean().truthy('1').falsy('0'),
  JWT_PUBLIC_KEY: Joi.string()
    .base64()
    .when('APP_ENV', { is: Joi.valid('dev', 'prod'), then: Joi.required() }),
  JWT_KEY_ID: Joi.string().default('dev'),
  JWT_ISSUER: Joi.string().default('farmx-auth'),
  JWT_AUDIENCE: Joi.string().default('farmx'),
  AUTH_SERVICE_URL: http('http://localhost:3001'),
  PRODUCT_SERVICE_URL: http('http://localhost:3005'),
  ORDER_SERVICE_URL: http('http://localhost:3007'),
  WAREHOUSE_SERVICE_URL: http('http://localhost:3014'),
  VET_SERVICE_URL: http('http://localhost:3016'),
  INTERNAL_SERVICE_TOKEN: Joi.string().min(32),
  RABBITMQ_URL: Joi.string()
    .uri({ scheme: ['amqp', 'amqps'] })
    .default('amqp://farmx:farmx@localhost:5672'),
  EVENTS_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
  WORKER_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
  OPENSEARCH_URL: http('http://localhost:9200'),
  // Empty in .env.example means "not set".
  OPENAI_API_KEY: Joi.string().empty(''),
  OPENAI_EMBEDDING_MODEL: Joi.string().max(80).default('text-embedding-3-small'),
  EMBEDDING_DIMENSIONS: Joi.number().integer().min(64).max(3072).default(512),
  EMBED_TIMEOUT_MS: Joi.number().integer().min(100).max(10_000).default(800),
  ASSISTANT_ENABLED: Joi.boolean().truthy('1').falsy('0').default(true),
  AI_PROVIDER: Joi.string().valid('anthropic', 'openai').default('anthropic'),
  ANTHROPIC_API_KEY: Joi.string().empty(''),
  ANTHROPIC_WORKSPACE_ID: Joi.string().trim().max(100).empty(''),
  ASSISTANT_MODEL: Joi.string().max(80).default('claude-opus-5-5'),
  ASSISTANT_EFFORT: Joi.string().valid('low', 'medium', 'high').default('low'),
  OPENAI_CHAT_MODEL: Joi.string()
    .max(80)
    .empty('')
    .when('AI_PROVIDER', { is: 'openai', then: Joi.required() }),
  ASSISTANT_NAME: Joi.string().trim().max(40).default('FarmX Sahayak'),
  ASSISTANT_DAILY_LIMIT: Joi.number().integer().min(1).max(1000).default(50),
  ASSISTANT_TURN_MS: Joi.number().integer().min(5_000).max(55_000).default(40_000),
});

/** The root `.env` sets a generic PORT for the gateway; this service reads SEARCH_SERVICE_PORT. */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Readonly<SearchConfig> =>
  createConfig<SearchConfig>(schema, {
    env: { ...env, PORT: env.SEARCH_SERVICE_PORT ?? '3017', SERVICE_NAME: 'search-service' },
  });

export const docsEnabled = (config: Pick<SearchConfig, 'DOCS_ENABLED' | 'APP_ENV'>): boolean =>
  config.DOCS_ENABLED ?? config.APP_ENV !== 'prod';
