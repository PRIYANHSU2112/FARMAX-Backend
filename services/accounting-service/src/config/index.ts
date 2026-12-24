import { type BaseConfig, Joi, createConfig } from '@farmx/common/config';

/** Infrastructure settings only. Accounting settings live in `acc_settings` (Accounting settings page). */
export interface AccountingConfig extends BaseConfig {
  /** The ONE shared FarmX database URL (root .env). */
  DATABASE_URL: string;
  DB_POOL_SIZE: number;
  /** redis-cache: revocation flags + RBAC cache (auth), rate limits, idempotency. */
  REDIS_CACHE_URL: string;
  DOCS_ENABLED?: boolean;
  JWT_PUBLIC_KEY?: string;
  JWT_KEY_ID: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
  AUTH_SERVICE_URL: string;
  /** Shared service-to-service token (≥ 32 chars): permission lookups, and every read of another service. */
  INTERNAL_SERVICE_TOKEN?: string;
  /** Owners of the money records the books are posted from. */
  ORDER_SERVICE_URL: string;
  PAYMENT_SERVICE_URL: string;
  VENDOR_SERVICE_URL: string;
  WAREHOUSE_SERVICE_URL: string;
  PRODUCT_SERVICE_URL: string;
  WALLET_SERVICE_URL: string;
  VET_SERVICE_URL: string;
  LOGISTICS_SERVICE_URL: string;
  ADS_SERVICE_URL: string;
  /** Scans of bills and proofs of payments. */
  MEDIA_SERVICE_URL: string;
  /** redis-queue: BullMQ (hourly reads, retries, month end). */
  REDIS_QUEUE_URL: string;
  RABBITMQ_URL: string;
  /** Off in tests: they call the readers themselves. */
  EVENTS_ENABLED: boolean;
  JOBS_ENABLED: boolean;
  /** Our GSTIN for a warehouse that has none of its own (same value as order-service). */
  SELLER_GSTIN?: string;
  /** Printed on the documents this service issues (same values as order-service). */
  SELLER_LEGAL_NAME?: string;
  SELLER_ADDRESS?: string;
}

const serviceUrl = (port: number) =>
  Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default(`http://localhost:${String(port)}`);
const offInTests = (parent: { NODE_ENV?: string }) => parent.NODE_ENV !== 'test';

const schema = Joi.object<AccountingConfig>({
  DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),
  // Small pool: the service runs under mem_limit 384m (runtime limits rule).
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
  ORDER_SERVICE_URL: serviceUrl(3007),
  PAYMENT_SERVICE_URL: serviceUrl(3009),
  VENDOR_SERVICE_URL: serviceUrl(3020),
  WAREHOUSE_SERVICE_URL: serviceUrl(3014),
  PRODUCT_SERVICE_URL: serviceUrl(3005),
  WALLET_SERVICE_URL: serviceUrl(3012),
  VET_SERVICE_URL: serviceUrl(3016),
  LOGISTICS_SERVICE_URL: serviceUrl(3018),
  ADS_SERVICE_URL: serviceUrl(3019),
  MEDIA_SERVICE_URL: serviceUrl(3002),
  REDIS_QUEUE_URL: Joi.string()
    .uri({ scheme: ['redis', 'rediss'] })
    .default('redis://localhost:6380'),
  RABBITMQ_URL: Joi.string()
    .uri({ scheme: ['amqp', 'amqps'] })
    .default('amqp://farmx:farmx@localhost:5672'),
  EVENTS_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
  JOBS_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
  SELLER_GSTIN: Joi.string().length(15).empty(''),
  SELLER_LEGAL_NAME: Joi.string().max(120).empty(''),
  SELLER_ADDRESS: Joi.string().max(300).empty(''),
});

/** The root `.env` sets a generic PORT for the gateway; this service reads ACCOUNTING_SERVICE_PORT. */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Readonly<AccountingConfig> =>
  createConfig<AccountingConfig>(schema, {
    env: {
      ...env,
      PORT: env.ACCOUNTING_SERVICE_PORT ?? '3021',
      SERVICE_NAME: 'accounting-service',
    },
  });

export const docsEnabled = (config: Pick<AccountingConfig, 'DOCS_ENABLED' | 'APP_ENV'>): boolean =>
  config.DOCS_ENABLED ?? config.APP_ENV !== 'prod';
