import { type BaseConfig, Joi, createConfig } from '@farmx/common/config';

/**
 * Infrastructure settings only. Prices, capacity, limits and working hours live in the approved
 * rate card (DB), never in env.
 */
export interface AdsConfig extends BaseConfig {
  /** The ONE shared FarmX database URL (root .env). */
  DATABASE_URL: string;
  DB_POOL_SIZE: number;
  /** redis-cache: revocation flags + RBAC cache (auth), rate limits, idempotency, rate card. */
  REDIS_CACHE_URL: string;
  DOCS_ENABLED?: boolean;
  JWT_PUBLIC_KEY?: string;
  JWT_KEY_ID: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
  AUTH_SERVICE_URL: string;
  /** Shared service-to-service token (≥ 32 chars). Unset → `/internal/*` routes are off. */
  INTERNAL_SERVICE_TOKEN?: string;
  /** Serve-token HMAC keys `kid:secret[,kid:secret]`: every key verifies, ADS_SERVE_KID signs. */
  ADS_SERVE_KEYS: string;
  ADS_SERVE_KID: string;
  /** redis-queue (BullMQ): delayed hold / payment expiry, refund fallback, 15-min sweeper. */
  REDIS_QUEUE_URL: string;
  RABBITMQ_URL: string;
  /** Outbox relay + event consumer (off in tests). */
  EVENTS_ENABLED: boolean;
  /** BullMQ jobs (off in tests). */
  JOBS_ENABLED: boolean;
  PAYMENT_SERVICE_URL: string;
  FARM_SERVICE_URL: string;
  PRODUCT_SERVICE_URL: string;
  /** Attribution reads the order (buyer, lines) after order.confirmed.v1. */
  ORDER_SERVICE_URL: string;
  /** GST state of FarmX (supplier): 37 = Andhra Pradesh. Same keys as order-service. */
  SELLER_STATE_CODE: string;
  SELLER_GSTIN?: string;
  SELLER_LEGAL_NAME?: string;
  SELLER_ADDRESS?: string;
  /** support-service topic codes of ad questions (tickets per 100 bookings), comma-separated. */
  ADS_SUPPORT_TOPICS: string;
}

const offInTests = (parent: { NODE_ENV?: string }) => parent.NODE_ENV !== 'test';
const HTTP_URL = Joi.string().uri({ scheme: ['http', 'https'] });

const KID = /^[A-Za-z0-9_-]{1,16}$/;
const SERVE_KEYS = /^[A-Za-z0-9_-]{1,16}:[^,]{32,}(,[A-Za-z0-9_-]{1,16}:[^,]{32,})*$/;

const schema = Joi.object<AdsConfig>({
  DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),
  // Small pool: ads-service runs under mem_limit 384m (D-73 runtime limits).
  DB_POOL_SIZE: Joi.number().integer().min(1).max(50).default(5),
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
  AUTH_SERVICE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('http://localhost:3001'),
  INTERNAL_SERVICE_TOKEN: Joi.string().min(32),
  ADS_SERVE_KEYS: Joi.string()
    .pattern(SERVE_KEYS)
    .messages({
      'string.pattern.base':
        'ADS_SERVE_KEYS must be "kid:secret[,kid:secret]" (kid 1–16 of A-Z a-z 0-9 _ -, secret ≥ 32 chars, no commas)',
    })
    .when('APP_ENV', {
      is: 'prod',
      then: Joi.required(),
      otherwise: Joi.string().default('dev:dev-only-ads-serve-key-not-for-production-01'),
    }),
  ADS_SERVE_KID: Joi.string()
    .pattern(KID)
    .when('APP_ENV', { is: 'prod', then: Joi.required(), otherwise: Joi.string().default('dev') }),
  REDIS_QUEUE_URL: Joi.string()
    .uri({ scheme: ['redis', 'rediss'] })
    .default('redis://localhost:6380'),
  RABBITMQ_URL: Joi.string()
    .uri({ scheme: ['amqp', 'amqps'] })
    .default('amqp://farmx:farmx@localhost:5672'),
  EVENTS_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
  JOBS_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
  PAYMENT_SERVICE_URL: HTTP_URL.default('http://localhost:3009'),
  FARM_SERVICE_URL: HTTP_URL.default('http://localhost:3003'),
  PRODUCT_SERVICE_URL: HTTP_URL.default('http://localhost:3005'),
  ORDER_SERVICE_URL: HTTP_URL.default('http://localhost:3007'),
  SELLER_STATE_CODE: Joi.string()
    .pattern(/^\d{2}$/)
    .default('37'),
  SELLER_GSTIN: Joi.string()
    .pattern(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/)
    .when('APP_ENV', { is: 'prod', then: Joi.required() }),
  SELLER_LEGAL_NAME: Joi.string().max(120).when('APP_ENV', { is: 'prod', then: Joi.required() }),
  SELLER_ADDRESS: Joi.string().max(300).when('APP_ENV', { is: 'prod', then: Joi.required() }),
  ADS_SUPPORT_TOPICS: Joi.string()
    .pattern(/^[A-Z0-9_-]+(,[A-Z0-9_-]+)*$/)
    .default('ADS'),
}).custom((config: AdsConfig) => {
  // A bad pair already failed the pattern above; these two need both values.
  const kids = config.ADS_SERVE_KEYS.split(',').map((pair) => pair.slice(0, pair.indexOf(':')));
  if (new Set(kids).size !== kids.length) throw new Error('ADS_SERVE_KEYS repeats a kid');
  if (!kids.includes(config.ADS_SERVE_KID))
    throw new Error(
      `ADS_SERVE_KID "${config.ADS_SERVE_KID}" is not one of the ADS_SERVE_KEYS kids`,
    );
  return config;
});

/** The root `.env` sets a generic PORT for the gateway; this service reads ADS_SERVICE_PORT. */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Readonly<AdsConfig> =>
  createConfig<AdsConfig>(schema, {
    env: { ...env, PORT: env.ADS_SERVICE_PORT ?? '3019', SERVICE_NAME: 'ads-service' },
  });

export const docsEnabled = (config: Pick<AdsConfig, 'DOCS_ENABLED' | 'APP_ENV'>): boolean =>
  config.DOCS_ENABLED ?? config.APP_ENV !== 'prod';
