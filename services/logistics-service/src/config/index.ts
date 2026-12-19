import { type BaseConfig, Joi, createConfig } from '@farmx/common/config';

/** Infrastructure settings only (D-67). Business settings live in `logistics_settings`. */
export interface LogisticsConfig extends BaseConfig {
  /** The ONE shared FarmX database URL (root .env). */
  DATABASE_URL: string;
  DB_POOL_SIZE: number;
  /** redis-cache: revocation flags + RBAC cache (auth), rate limits, idempotency, caches. */
  REDIS_CACHE_URL: string;
  /** redis-queue: BullMQ (document expiry, projections resync). */
  REDIS_QUEUE_URL: string;
  DOCS_ENABLED?: boolean;
  /** Access tokens are verified with auth-service's PUBLIC key. */
  JWT_PUBLIC_KEY?: string;
  JWT_KEY_ID: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
  /** auth-service: permission-cache fallback. */
  AUTH_SERVICE_URL: string;
  /** media-service: signed read URLs / deletes of private driver files. */
  MEDIA_SERVICE_URL: string;
  /** warehouse-service: fleet master (`/internal/wms/driver/*`). */
  WAREHOUSE_SERVICE_URL: string;
  /** payment-service: driver fund accounts + payouts (`/internal/payouts/*`, D-67 Phase 6). */
  PAYMENT_SERVICE_URL: string;
  /** order-service: delivery fee per order (`/internal/orders/delivery-fees`, D-80 trip costing). */
  ORDER_SERVICE_URL: string;
  /** Home weather card (Open-Meteo, no key; only a ~11 km grid point leaves FarmX). */
  WEATHER_ENABLED: boolean;
  WEATHER_API_URL: string;
  /** Public IFSC lookup (bank + branch names of the driver's bank form). */
  IFSC_API_URL: string;
  /** Shared service-to-service token (≥ 32 chars). Unset → `/internal/*` calls are off. */
  INTERNAL_SERVICE_TOKEN?: string;
  RABBITMQ_URL: string;
  /** Outbox relay + fleet event consumer (off in tests). */
  EVENTS_ENABLED: boolean;
  /** BullMQ jobs (off in tests). */
  JOBS_ENABLED: boolean;
  /** AES-256-GCM key (32 bytes, base64) for PAN and document numbers. Required outside local / test. */
  LOGISTICS_PII_ENC_KEY?: string;
  /** Keyed HMAC secret (dedupe of PAN / document numbers). Required outside local / test. */
  LOGISTICS_PII_HMAC_KEY?: string;
}

const offInTests = (parent: { NODE_ENV?: string }) => parent.NODE_ENV !== 'test';
const http = (fallback: string) =>
  Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default(fallback);
const requiredOutsideLocal = (s: Joi.StringSchema) =>
  s.when('APP_ENV', { is: Joi.valid('dev', 'prod'), then: Joi.required() });

const schema = Joi.object<LogisticsConfig>({
  DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),
  DB_POOL_SIZE: Joi.number().integer().min(1).max(50).default(10),
  REDIS_CACHE_URL: Joi.string()
    .uri({ scheme: ['redis', 'rediss'] })
    .default('redis://localhost:6379'),
  REDIS_QUEUE_URL: Joi.string()
    .uri({ scheme: ['redis', 'rediss'] })
    .default('redis://localhost:6380'),
  DOCS_ENABLED: Joi.boolean().truthy('1').falsy('0'),
  JWT_PUBLIC_KEY: requiredOutsideLocal(Joi.string().base64()),
  JWT_KEY_ID: Joi.string().default('dev'),
  JWT_ISSUER: Joi.string().default('farmx-auth'),
  JWT_AUDIENCE: Joi.string().default('farmx'),
  AUTH_SERVICE_URL: http('http://localhost:3001'),
  MEDIA_SERVICE_URL: http('http://localhost:3002'),
  WAREHOUSE_SERVICE_URL: http('http://localhost:3014'),
  PAYMENT_SERVICE_URL: http('http://localhost:3009'),
  ORDER_SERVICE_URL: http('http://localhost:3007'),
  WEATHER_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
  WEATHER_API_URL: http('https://api.open-meteo.com/v1/forecast'),
  IFSC_API_URL: http('https://ifsc.razorpay.com'),
  INTERNAL_SERVICE_TOKEN: Joi.string().min(32),
  RABBITMQ_URL: Joi.string()
    .uri({ scheme: ['amqp', 'amqps'] })
    .default('amqp://farmx:farmx@localhost:5672'),
  EVENTS_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
  JOBS_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
  LOGISTICS_PII_ENC_KEY: requiredOutsideLocal(Joi.string().base64()),
  LOGISTICS_PII_HMAC_KEY: requiredOutsideLocal(Joi.string().min(32)),
});

/** The root `.env` sets a generic PORT for the gateway; this service reads LOGISTICS_SERVICE_PORT. */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Readonly<LogisticsConfig> =>
  createConfig<LogisticsConfig>(schema, {
    env: { ...env, PORT: env.LOGISTICS_SERVICE_PORT ?? '3018', SERVICE_NAME: 'logistics-service' },
  });

export const docsEnabled = (config: Pick<LogisticsConfig, 'DOCS_ENABLED' | 'APP_ENV'>): boolean =>
  config.DOCS_ENABLED ?? config.APP_ENV !== 'prod';
