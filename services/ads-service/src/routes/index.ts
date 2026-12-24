import type { DocsOptions, ServiceModule } from '@farmx/common/server';

import type { AdsConfig } from '../config/index.js';
import {
  ADMIN_ADS_BOOKINGS_TAG,
  ADMIN_ADS_MONEY_TAG,
  ADMIN_ADS_REVIEW_TAG,
  VENDOR_ADS_TAG,
} from '../docs/shared.js';
import { accountingInternalModule } from '../features/accounting/index.js';
import { adjustmentsModule } from '../features/adjustments/index.js';
import { advertisersInternalModule, advertisersModule } from '../features/advertisers/index.js';
import { audiencesModule } from '../features/audiences/index.js';
import { auditModule } from '../features/audit/index.js';
import { bookingsAdminModule, bookingsModule } from '../features/bookings/index.js';
import { creativesModule, reviewTermsModule } from '../features/creatives/index.js';
import { invoicesAdminModule, invoicesModule } from '../features/invoices/index.js';
import { paymentsModule } from '../features/payments/index.js';
import { reviewsModule } from '../features/reviews/index.js';
import { ADMIN_ADS_SETUP_TAG, placementsModule } from '../features/placements/index.js';
import { seatsModule } from '../features/seats/index.js';
import { ADMIN_ADS_INSIGHTS_TAG, insightsModule } from '../features/insights/index.js';
import { reportsModule } from '../features/reports/index.js';
import { FARMER_ADS_TAG, servingModule } from '../features/serving/index.js';
import { trackingModule } from '../features/tracking/index.js';
import { walletAdminModule, walletModule } from '../features/wallet/index.js';

/**
 * ads-service (D-73): ad placements, rate cards, advertisers, bookings, review and serving.
 * Gateway maps `/v1/admin/ads/*` → `/admin/ads/*` (staff), `/v1/vendor/ads/*` → `/vendor/ads/*`
 * (vendor users, VENDOR-scoped grants) and `/v1/ads/*` → `/ads/*` (farmer app).
 * `/internal/*` is never routed by the gateway.
 */
export const features: readonly ServiceModule[] = [
  auditModule,
  placementsModule,
  advertisersModule,
  advertisersInternalModule,
  seatsModule,
  walletModule,
  walletAdminModule,
  invoicesModule,
  invoicesAdminModule,
  paymentsModule,
  audiencesModule,
  bookingsModule,
  bookingsAdminModule,
  adjustmentsModule,
  creativesModule,
  reviewTermsModule,
  reviewsModule,
  servingModule,
  trackingModule,
  reportsModule,
  insightsModule,
  accountingInternalModule,
];

/** Spec only (`/api-docs.json`); the gateway merges it into the single FarmX Swagger UI. */
export const createDocsOptions = (config: AdsConfig): DocsOptions => ({
  title: 'FarmX Ads Service API',
  version: config.SERVICE_VERSION,
  description:
    'Ad & campaign management: placements P1–P7, effective-dated rate cards (fare = base × (reach/100)^0.8 × season × fill × lead time, clamped), advertiser profiles, the six booking steps (audience → seats → pay), Creative Studio with eight prechecks, the review gates (authorisation → content → Clinical Lead, three different people, working-time SLA), the ad wallet, GST invoices / credit notes and two-person money requests. Money is a decimal rupee string; amounts in paise are integers.',
  tags: [
    { name: 'Health', description: 'Public liveness and readiness probes.' },
    {
      name: FARMER_ADS_TAG,
      description:
        'Farmer app (CUSTOMER token): ads matched to the caller’s farm for a placement, and the views / taps / add-to-carts the app reports back.',
    },
    {
      name: ADMIN_ADS_SETUP_TAG,
      description:
        'Staff: advertisers, placements and rate cards (a Super Admin who did not propose a card approves it).',
    },
    {
      name: ADMIN_ADS_BOOKINGS_TAG,
      description:
        'Staff: every ad booking with its slot-days, timeline, payments, refunds and documents.',
    },
    {
      name: ADMIN_ADS_MONEY_TAG,
      description:
        'Staff: ad wallets and ledgers, invoices / credit notes (GST register) and money requests (credits, wallet refunds): raised by Ad Ops, approved by Finance or a Super Admin who did not raise them.',
    },
    {
      name: ADMIN_ADS_REVIEW_TAG,
      description:
        'Staff: the ad review queue (authorise, validate content, Clinical Lead) and the Banned & Claim Words the prechecks use.',
    },
    {
      name: ADMIN_ADS_INSIGHTS_TAG,
      description:
        'Staff: booking and wallet stats, Ad Results per booking, Ad Revenue (take rate, fill heat grid, concentration, alerts) and Ad Health (funnel, review speed, return codes, pause causes).',
    },
    {
      name: VENDOR_ADS_TAG,
      description:
        'Vendor users (VENDOR-scoped role with vendor_ads.view / vendor_ads.manage): book ads in six steps, Creative Studio, wallet and top-ups, invoices. With grants for several advertisers, send X-Advertiser-Id.',
    },
  ],
});
