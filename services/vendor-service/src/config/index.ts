import { type BaseConfig, Joi, createConfig } from '@farmx/common/config';

/** Infrastructure settings and the few settlement limits finance sets per environment. */
export interface VendorConfig extends BaseConfig {
  /** The ONE shared FarmX database URL (root .env). */
  DATABASE_URL: string;
  DB_POOL_SIZE: number;
  /** redis-cache: revocation flags + RBAC cache (auth), rate limits, idempotency, KPI cache. */
  REDIS_CACHE_URL: string;
  DOCS_ENABLED?: boolean;
  JWT_PUBLIC_KEY?: string;
  JWT_KEY_ID: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
  AUTH_SERVICE_URL: string;
  /** Shared service-to-service token (≥ 32 chars). Unset → warehouse reads are off. */
  INTERNAL_SERVICE_TOKEN?: string;
  WAREHOUSE_SERVICE_URL: string;
  /** D-79 saga / master-data upstreams (internal routes, service token). */
  ADS_SERVICE_URL: string;
  /** D-79 P10 vendor home + search: open leads (call-service internal). */
  CALL_SERVICE_URL: string;
  CATALOG_SERVICE_URL: string;
  FARM_SERVICE_URL: string;
  PRODUCT_SERVICE_URL: string;
  /** D-79 P8: liquidation programmes become order-service promotions. */
  ORDER_SERVICE_URL: string;
  /** D-84: the CA's TDS rule for goods. Unset (tests) = no TDS. */
  ACCOUNTING_SERVICE_URL?: string;
  /** D-84: who the daily vendor bills are made out to (the GSTIN of a warehouse without its own). */
  SELLER_GSTIN?: string;
  SELLER_LEGAL_NAME?: string;
  SELLER_ADDRESS?: string;
  /** D-79 private vendor files (tax invoices, KYC): receipts verified locally, reads by signed URL. */
  MEDIA_SERVICE_URL: string;
  /** redis-queue (BullMQ): payable pricing, the daily run, the 15-min sweep. */
  REDIS_QUEUE_URL: string;
  RABBITMQ_URL: string;
  EVENTS_ENABLED: boolean;
  JOBS_ENABLED: boolean;
  /** Payee account keys `kid:base64(32 bytes)[,…]`: every key decrypts, VENDOR_PAYEE_KID encrypts. */
  VENDOR_PAYEE_KEYS: string;
  VENDOR_PAYEE_KID: string;
  /** Daily run cut-off (IST HH:mm): payables accrued after it wait for the next working day. */
  SETTLEMENT_CUTOFF_IST: string;
  /** A run at or above this net (paise) needs a second, Super Admin approval (§20.3). */
  SETTLEMENT_DUAL_CONTROL_PAISE: number;
  /** Unpaid vendor money (paise) above which finance is alerted once a day. */
  SETTLEMENT_EXPOSURE_CEILING_PAISE: number;
  /** D-79: a vendor tax invoice matches when its total is within this many paise of its daily bills. */
  SETTLEMENT_INVOICE_TOLERANCE_PAISE: number;
  /** D-79 onboarding: HMAC key of applicant session / resume tokens (≥ 32 chars; required in dev/prod). */
  VENDOR_APPLICATION_SECRET: string;
  /** Vendor portal origin: resume links in applicant emails. */
  VENDOR_PORTAL_ORIGIN: string;
  /** New-applicant mobile OTPs per IST day (first-time verifications only); alert at 80 %, 503 at 100 %. */
  ONBOARDING_OTP_DAILY_CAP: number;
  /** A DRAFT application idle this many days turns ABANDONED (still resumable; data kept). */
  APPLICATION_ABANDON_DAYS: number;
  /** D-79 P4: days a vendor has to accept a sent agreement before it expires. */
  AGREEMENT_ACCEPT_DAYS: number;
}

const offInTests = (parent: { NODE_ENV?: string }) => parent.NODE_ENV !== 'test';
const HTTP_URL = Joi.string().uri({ scheme: ['http', 'https'] });
const KEYS = /^[A-Za-z0-9_-]{1,16}:[A-Za-z0-9+/]{43}=(,[A-Za-z0-9_-]{1,16}:[A-Za-z0-9+/]{43}=)*$/;

const schema = Joi.object<VendorConfig>({
  DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),
  // Small pool: vendor-service runs under mem_limit 384m (runtime limits rule).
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
  AUTH_SERVICE_URL: HTTP_URL.default('http://localhost:3001'),
  INTERNAL_SERVICE_TOKEN: Joi.string().min(32),
  WAREHOUSE_SERVICE_URL: HTTP_URL.default('http://localhost:3014'),
  ADS_SERVICE_URL: HTTP_URL.default('http://localhost:3019'),
  CALL_SERVICE_URL: HTTP_URL.default('http://localhost:3011'),
  CATALOG_SERVICE_URL: HTTP_URL.default('http://localhost:3004'),
  FARM_SERVICE_URL: HTTP_URL.default('http://localhost:3003'),
  PRODUCT_SERVICE_URL: HTTP_URL.default('http://localhost:3005'),
  ORDER_SERVICE_URL: HTTP_URL.default('http://localhost:3007'),
  MEDIA_SERVICE_URL: HTTP_URL.default('http://localhost:3002'),
  ACCOUNTING_SERVICE_URL: HTTP_URL.when('NODE_ENV', {
    is: 'test',
    otherwise: Joi.string().default('http://localhost:3021'),
  }),
  SELLER_GSTIN: Joi.string().length(15).empty(''),
  SELLER_LEGAL_NAME: Joi.string().max(120).empty(''),
  SELLER_ADDRESS: Joi.string().max(300).empty(''),
  REDIS_QUEUE_URL: Joi.string()
    .uri({ scheme: ['redis', 'rediss'] })
    .default('redis://localhost:6380'),
  RABBITMQ_URL: Joi.string()
    .uri({ scheme: ['amqp', 'amqps'] })
    .default('amqp://farmx:farmx@localhost:5672'),
  EVENTS_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
  JOBS_ENABLED: Joi.boolean().truthy('1').falsy('0').default(offInTests),
  VENDOR_PAYEE_KEYS: Joi.string()
    .pattern(KEYS)
    .messages({
      'string.pattern.base':
        'VENDOR_PAYEE_KEYS must be "kid:base64[,kid:base64]" (kid 1–16 of A-Z a-z 0-9 _ -, key = 32 bytes base64)',
    })
    .when('APP_ENV', {
      is: 'prod',
      then: Joi.required(),
      otherwise: Joi.string().default('dev:ZGV2LW9ubHktcGF5ZWUta2V5LW5vdC1mb3ItcHJvZCE='),
    }),
  VENDOR_PAYEE_KID: Joi.string()
    .pattern(/^[A-Za-z0-9_-]{1,16}$/)
    .when('APP_ENV', { is: 'prod', then: Joi.required(), otherwise: Joi.string().default('dev') }),
  SETTLEMENT_CUTOFF_IST: Joi.string()
    .pattern(/^([01]\d|2[0-3]):[0-5]\d$/)
    .default('17:00'),
  SETTLEMENT_DUAL_CONTROL_PAISE: Joi.number().integer().min(1).default(50_000_000),
  SETTLEMENT_EXPOSURE_CEILING_PAISE: Joi.number().integer().min(1).default(500_000_000),
  SETTLEMENT_INVOICE_TOLERANCE_PAISE: Joi.number().integer().min(0).default(100),
  VENDOR_APPLICATION_SECRET: Joi.string()
    .min(32)
    .when('APP_ENV', { is: Joi.valid('dev', 'prod'), then: Joi.required(), otherwise: Joi.string().default('test-only-vendor-application-secret-0123456789') }),
  VENDOR_PORTAL_ORIGIN: HTTP_URL.default('http://localhost:5175'),
  ONBOARDING_OTP_DAILY_CAP: Joi.number().integer().min(1).default(500),
  APPLICATION_ABANDON_DAYS: Joi.number().integer().min(7).default(90),
  AGREEMENT_ACCEPT_DAYS: Joi.number().integer().min(1).max(90).default(14),
}).custom((config: VendorConfig) => {
  const kids = config.VENDOR_PAYEE_KEYS.split(',').map((pair) => pair.slice(0, pair.indexOf(':')));
  if (new Set(kids).size !== kids.length) throw new Error('VENDOR_PAYEE_KEYS repeats a kid');
  if (!kids.includes(config.VENDOR_PAYEE_KID))
    throw new Error(`VENDOR_PAYEE_KID "${config.VENDOR_PAYEE_KID}" is not one of the VENDOR_PAYEE_KEYS kids`);
  return config;
});

/** The root `.env` sets a generic PORT for the gateway; this service reads VENDOR_SERVICE_PORT. */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Readonly<VendorConfig> =>
  createConfig<VendorConfig>(schema, {
    env: { ...env, PORT: env.VENDOR_SERVICE_PORT ?? '3020', SERVICE_NAME: 'vendor-service' },
  });

export const docsEnabled = (config: Pick<VendorConfig, 'DOCS_ENABLED' | 'APP_ENV'>): boolean =>
  config.DOCS_ENABLED ?? config.APP_ENV !== 'prod';
