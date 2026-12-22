import { type BaseConfig, Joi, createConfig } from '@farmx/common/config';

/** Infrastructure settings only (D-63). Clinical rules live in code + vet settings. */
export interface VetConfig extends BaseConfig {
  /** The ONE shared FarmX database URL (root .env). */
  DATABASE_URL: string;
  DB_POOL_SIZE: number;
  /** redis-cache: revocation flags + RBAC cache (auth), farm-access cache, rate limits. */
  REDIS_CACHE_URL: string;
  /** redis-queue: BullMQ (flock reconcile, housekeeping). */
  REDIS_QUEUE_URL: string;
  DOCS_ENABLED?: boolean;
  /** Access tokens are verified with auth-service's PUBLIC key. */
  JWT_PUBLIC_KEY?: string;
  JWT_KEY_ID: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
  /** auth-service: permission-cache fallback. */
  AUTH_SERVICE_URL: string;
  /** farm-service: farm ownership + status (`/internal/farms/:id`). */
  FARM_SERVICE_URL: string;
  /** media-service: signed read URLs of certificates (receipts are verified locally). */
  MEDIA_SERVICE_URL: string;
  /**
   * Masked-call vendor (D-63; env VET_TELEPHONY_PROVIDER): none = VOICE unavailable; mock = dev / test only (refused in prod
   * until a real vendor adapter exists, so farmers never pay for a call that cannot connect).
   */
  TELEPHONY_PROVIDER: 'none' | 'mock';
  /** HMAC-SHA256 secret of the telephony webhook (`x-telephony-signature`). */
  TELEPHONY_WEBHOOK_SECRET?: string;
  /** The masked number both sides see (vendor-assigned; mock default). */
  TELEPHONY_VIRTUAL_NUMBER: string;
  /**
   * D-81 P4 in-app calls (env VET_RTC_PROVIDER): none = no VIDEO, VOICE only through telephony; mock = dev / test
   * (fake tokens, refused in prod); agora = Agora RTC (AGORA_APP_ID + AGORA_APP_CERTIFICATE, server only).
   */
  RTC_PROVIDER: 'none' | 'mock' | 'agora';
  AGORA_APP_ID?: string;
  AGORA_APP_CERTIFICATE?: string;
  /** Agora channel-event webhook secret (`Agora-Signature-V2` = HMAC-SHA256 of the raw body). */
  AGORA_NCS_SECRET?: string;
  /** Derives each session's media key + salt (HMAC); never sent anywhere but to the two participants. */
  RTC_MEDIA_SECRET?: string;
  /** notification-service: the urgent push lane (call rings and cancels). */
  NOTIFICATION_SERVICE_URL: string;
  /** payment-service: VET_SERVICE payments (`/internal/payments/vet`), cancel, live status. */
  PAYMENT_SERVICE_URL: string;
  /** order-service: the internal order view (Ask a vet about this order). */
  ORDER_SERVICE_URL: string;
  /** RabbitMQ: outbox relay (vet events) + the payment outcome consumer. */
  RABBITMQ_URL: string;
  /** Outbox relay + consumer (off in tests). */
  EVENTS_ENABLED: boolean;
  /** Allowed browser Origins of the chat socket (comma-separated; prod: https only, no *). */
  VET_WS_ORIGINS: string;
  /** Realtime fan-out between replicas: streams (default), pubsub, or local (tests). */
  REALTIME_TRANSPORT: 'streams' | 'pubsub' | 'local';
  /** Realtime outbox relay (off in tests: they drain it explicitly). */
  REALTIME_RELAY_ENABLED: boolean;
  /** D-81: Socket.IO at `/vet/socket.io` (vet app + farmer app). */
  VET_SOCKET_ENABLED: boolean;
  /** D-81: the raw WebSocket `/vet/chat/ws`, kept until the farmer app has moved to Socket.IO. */
  VET_LEGACY_WS_ENABLED: boolean;
  /** product-service internal clinical facts (actives, withdrawal, antimicrobial, pack). */
  PRODUCT_SERVICE_URL: string;
  /** inventory-service availability (pack rounding / substitution). */
  INVENTORY_SERVICE_URL: string;
  /**
   * Prescription signing keys "kid:secret,kid2:secret2" (secret ≥ 32 chars). Old kids stay so old
   * signatures verify; RX_SIGNING_KID signs new ones. Required in prod.
   */
  RX_SIGNING_KEYS: string;
  RX_SIGNING_KID: string;
  /** Public base URL of the API (QR / share links: `<base>/v1/vet/public/…`). */
  PUBLIC_BASE_URL: string;
  /** Shared service-to-service token (≥ 32 chars). Unset → farm checks answer 503. */
  INTERNAL_SERVICE_TOKEN?: string;
  /** BullMQ jobs (off in tests). */
  JOBS_ENABLED: boolean;
}

const offInTests = (parent: { NODE_ENV?: string }) => parent.NODE_ENV !== 'test';
const http = (fallback: string) =>
  Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default(fallback);

const schema = Joi.object<VetConfig>({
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
  JWT_PUBLIC_KEY: Joi.string()
    .base64()
    .when('APP_ENV', { is: Joi.valid('dev', 'prod'), then: Joi.required() }),
  JWT_KEY_ID: Joi.string().default('dev'),
  JWT_ISSUER: Joi.string().default('farmx-auth'),
  JWT_AUDIENCE: Joi.string().default('farmx'),
  AUTH_SERVICE_URL: http('http://localhost:3001'),
  FARM_SERVICE_URL: http('http://localhost:3003'),
  MEDIA_SERVICE_URL: http('http://localhost:3002'),
  TELEPHONY_PROVIDER: Joi.when('APP_ENV', {
    is: 'prod',
    then: Joi.string().valid('none').default('none'),
    otherwise: Joi.string().valid('none', 'mock').default('mock'),
  }),
  TELEPHONY_WEBHOOK_SECRET: Joi.string().min(32),
  TELEPHONY_VIRTUAL_NUMBER: Joi.string()
    .pattern(/^\+?[0-9]{8,15}$/)
    .default('+910000000000'),
  RTC_PROVIDER: Joi.when('APP_ENV', {
    is: 'prod',
    then: Joi.string().valid('none', 'agora').default('none'),
    otherwise: Joi.string().valid('none', 'mock', 'agora').default('mock'),
  }),
  AGORA_APP_ID: Joi.when('RTC_PROVIDER', {
    is: 'agora',
    then: Joi.string()
      .pattern(/^[0-9a-f]{32}$/)
      .required(),
    otherwise: Joi.string().pattern(/^[0-9a-f]{32}$/),
  }),
  AGORA_APP_CERTIFICATE: Joi.when('RTC_PROVIDER', {
    is: 'agora',
    then: Joi.string()
      .pattern(/^[0-9a-f]{32}$/)
      .required(),
    otherwise: Joi.string().pattern(/^[0-9a-f]{32}$/),
  }),
  AGORA_NCS_SECRET: Joi.string().min(16),
  RTC_MEDIA_SECRET: Joi.when('RTC_PROVIDER', {
    is: 'agora',
    then: Joi.string().min(32).required(),
    otherwise: Joi.string().min(32),
  }),
  NOTIFICATION_SERVICE_URL: http('http://localhost:3010'),
  PAYMENT_SERVICE_URL: http('http://localhost:3009'),
  ORDER_SERVICE_URL: http('http://localhost:3007'),
  RABBITMQ_URL: Joi.string()
    .uri({ scheme: ['amqp', 'amqps'] })
    .default('amqp://farmx:farmx@localhost:5672'),
  EVENTS_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
  VET_WS_ORIGINS: Joi.string()
    .allow('')
    .default('')
    .when('APP_ENV', {
      is: 'prod',
      then: Joi.string()
        .custom((value: string, helpers) =>
          value
            .split(',')
            .map((o) => o.trim())
            .every((o) => o.startsWith('https://') && !o.includes('*'))
            ? value
            : helpers.error('any.invalid'),
        )
        .messages({
          'any.invalid': 'VET_WS_ORIGINS must be comma-separated https origins in prod (no *)',
        }),
    }),
  REALTIME_TRANSPORT: Joi.string().valid('streams', 'pubsub', 'local').default('streams'),
  REALTIME_RELAY_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
  VET_SOCKET_ENABLED: Joi.boolean().truthy('1').falsy('0').default(true),
  VET_LEGACY_WS_ENABLED: Joi.boolean().truthy('1').falsy('0').default(true),
  PRODUCT_SERVICE_URL: http('http://localhost:3005'),
  INVENTORY_SERVICE_URL: http('http://localhost:3008'),
  RX_SIGNING_KEYS: Joi.string()
    .pattern(/^[A-Za-z0-9_-]{1,16}:[^,]{32,}(,[A-Za-z0-9_-]{1,16}:[^,]{32,})*$/)
    .when('APP_ENV', {
      is: 'prod',
      then: Joi.required(),
      otherwise: Joi.string().default('dev:dev-only-rx-signing-key-not-for-production-0001'),
    }),
  RX_SIGNING_KID: Joi.string()
    .pattern(/^[A-Za-z0-9_-]{1,16}$/)
    .when('APP_ENV', { is: 'prod', then: Joi.required(), otherwise: Joi.string().default('dev') }),
  PUBLIC_BASE_URL: http('http://localhost:3000'),
  INTERNAL_SERVICE_TOKEN: Joi.string().min(32),
  JOBS_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
});

/**
 * The root `.env` sets a generic PORT for the gateway; this service reads VET_SERVICE_PORT. The
 * telephony settings are VET_-prefixed in the shared `.env` (call-service owns TELEPHONY_PROVIDER
 * and needs a real vendor in prod, while vet-service allows only `none` there until it has one).
 */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Readonly<VetConfig> =>
  createConfig<VetConfig>(schema, {
    env: {
      ...env,
      PORT: env.VET_SERVICE_PORT ?? '3016',
      SERVICE_NAME: 'vet-service',
      TELEPHONY_PROVIDER: env.VET_TELEPHONY_PROVIDER,
      TELEPHONY_WEBHOOK_SECRET: env.VET_TELEPHONY_WEBHOOK_SECRET,
      TELEPHONY_VIRTUAL_NUMBER: env.VET_TELEPHONY_VIRTUAL_NUMBER,
      RTC_PROVIDER: env.VET_RTC_PROVIDER,
      RTC_MEDIA_SECRET: env.VET_RTC_MEDIA_SECRET,
    },
  });

/** Parsed chat-socket Origin allowlist (a request without an Origin = native app, accepted). */
export const wsOrigins = (config: Pick<VetConfig, 'VET_WS_ORIGINS'>): string[] =>
  config.VET_WS_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter((o) => o.length > 0);

export const docsEnabled = (config: Pick<VetConfig, 'DOCS_ENABLED' | 'APP_ENV'>): boolean =>
  config.DOCS_ENABLED ?? config.APP_ENV !== 'prod';
