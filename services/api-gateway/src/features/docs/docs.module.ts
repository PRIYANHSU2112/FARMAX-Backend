import type { Logger } from '@farmx/common/logger';
import { type ServiceModule, defineModule, registerDocsUi } from '@farmx/common/server';

import type { GatewayConfig } from '../../config/index.js';
import { SYSTEM_OPENAPI } from '../system/index.js';
import type { DocsSource } from './docs.merge.js';
import { DocsAggregator } from './docs.service.js';

/** Every service in the single Swagger, in display order, with the gateway prefix of its paths. */
export const createDocsSources = (config: GatewayConfig): DocsSource[] => [
  {
    service: 'auth-service',
    baseUrl: config.AUTH_SERVICE_URL,
    publicPrefix: '/v1/auth',
    summary: 'Login, users, roles and permissions, sessions, admin audit log',
  },
  {
    service: 'media-service',
    baseUrl: config.MEDIA_SERVICE_URL,
    publicPrefix: '/v1/media',
    summary: 'Image / video / PDF upload (also at `/v1/upload`)',
  },
  {
    service: 'farm-service',
    baseUrl: config.FARM_SERVICE_URL,
    publicPrefix: '/v1',
    summary: 'Farm registration, Farm ID, KYC, duplicate review, geo masters',
  },
  {
    service: 'catalog-service',
    baseUrl: config.CATALOG_SERVICE_URL,
    publicPrefix: '/v1',
    summary: 'Product catalogue: categories and sub-categories (any depth), brands, banners',
  },
  {
    service: 'product-service',
    baseUrl: config.PRODUCT_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Products, variants, ingredients, regulatory data, media, dynamic lookups, category attributes and compliance profiles',
  },
  {
    service: 'user-service',
    baseUrl: config.USER_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Customer delivery addresses (default, audited), product wishlist, and the server-driven Home / All Categories layout (app + admin CMS)',
  },
  {
    service: 'order-service',
    baseUrl: config.ORDER_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Offers & coupons engine: admin promotions, public offers, offers for a cart, billing / tax-invoice preview',
  },
  {
    service: 'inventory-service',
    baseUrl: config.INVENTORY_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Central inventory: warehouses + PIN coverage, warehouse stock, receipts, damage, write-offs, approved adjustments, stock ledger, reservations',
  },
  {
    service: 'payment-service',
    baseUrl: config.PAYMENT_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Payments (Razorpay / mock), checkout verification, signed webhooks, refunds, reconciliation',
  },
  {
    service: 'notification-service',
    baseUrl: config.NOTIFICATION_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Notifications: in-app inbox + live SSE, push (FCM), email, SMS, preferences, devices; staff send, templates, delivery DLQ, analytics',
  },
  {
    service: 'call-service',
    baseUrl: config.CALL_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Book a Sales Call: recommended expert, pooled availability, slot holds, bookings, consents, call journey, expert queue, admin',
  },
  {
    service: 'wallet-service',
    baseUrl: config.WALLET_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Closed-loop customer wallet + reward points on double-entry PostgreSQL ledgers: Add Money, points, conversion',
  },
  {
    service: 'support-service',
    baseUrl: config.SUPPORT_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Help & Support for all apps: priority tickets with SLA, live chat (WebSocket), FAQ, legal pages, agent queue, company licences & certificates, dealer / partner applications',
  },
  {
    service: 'warehouse-service',
    baseUrl: config.WAREHOUSE_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Warehouse portal (D-56): warehouse master, setup wizard and status, service areas (districts, PINs), portal shell',
  },
  {
    service: 'quality-service',
    baseUrl: config.QUALITY_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Sampling & COA (D-60, W16): labs, SKU specification limits, samples, certificates of analysis, quality release / quarantine / recall, customer certificates and public verification',
  },
  {
    service: 'vet-service',
    baseUrl: config.VET_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Vet consults, chat, prescriptions and lab tests (D-63): sheds, flocks and the bird-count ledger (phase 1)',
  },
  {
    service: 'search-service',
    baseUrl: config.SEARCH_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Unified search (D-66): exact, keyword, semantic and hybrid search over products, medicines, diseases, warehouses, inventory, orders and prescriptions; index operations and search analytics',
  },
  {
    service: 'logistics-service',
    baseUrl: config.LOGISTICS_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Driver app and logistics management (D-67): driver profiles, consent, compliance documents with four-eyes review, eligibility for warehouse trips, fleet and trip copies',
  },
  {
    service: 'ads-service',
    baseUrl: config.ADS_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Ad & campaign management (D-73): placements P1–P7, effective-dated rate cards approved by a second person, advertiser profiles, seat-map fares',
  },
  {
    service: 'vendor-service',
    baseUrl: config.VENDOR_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Vendor settlement (D-77): vendor terms, payables from title events, deductions, daily settlement runs with maker-checker and dual control, manual payouts with UTR, reversals, statements',
  },
  {
    service: 'accounting-service',
    baseUrl: config.ACCOUNTING_SERVICE_URL,
    publicPrefix: '/v1',
    summary:
      'Accounting (D-84): chart of accounts, parties, journals, general ledger, manual journals and opening balances with a second approver, month lock and reopening, test books and Rebuild',
  },
];

/**
 * The ONE Swagger UI for all FarmX APIs (D-29): `/api-docs` (+ `/api-docs.json` for Postman).
 * Services only publish their spec; per-service docs are not routed by the gateway.
 */
export const createDocsModule = (config: GatewayConfig, logger: Logger): ServiceModule => {
  const aggregator = new DocsAggregator({
    sources: createDocsSources(config),
    logger,
    version: config.SERVICE_VERSION,
    extra: [
      {
        source: {
          service: 'api-gateway',
          baseUrl: '',
          publicPrefix: '/v1',
          summary: 'System Monitoring: health of every service (Super Admin)',
        },
        spec: SYSTEM_OPENAPI,
      },
    ],
  });
  return defineModule({
    name: 'docs',
    routes: async (app) => {
      await registerDocsUi(app, { title: 'FarmX API', load: () => aggregator.get() });
    },
  });
};
