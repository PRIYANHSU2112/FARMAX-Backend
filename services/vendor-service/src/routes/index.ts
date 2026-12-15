import type { DocsOptions, ServiceModule } from '@farmx/common/server';

import type { VendorConfig } from '../config/index.js';
import { ADMIN_SETTLEMENT_TAG, ADMIN_VENDORS_TAG, VENDOR_ONBOARDING_TAG, VENDOR_PORTAL_TAG } from '../docs/shared.js';
import { agreementsAdminModule, agreementsVendorModule } from '../features/agreements/index.js';
import { catalogueAdminModule, catalogueVendorModule } from '../features/catalogue/index.js';
import { insightsVendorModule } from '../features/insights/index.js';
import { applicationsAdminModule, applicationsModule, applicationsVendorModule, vendorRegistryAdminModule, vendorRegistryModule } from '../features/applications/index.js';
import { auditModule } from '../features/audit/index.js';
import { linksModule } from '../features/links/index.js';
import { licencesAdminModule, licencesVendorModule, masterAdminModule, masterVendorModule, profilesInternalModule, profilesModule } from '../features/profiles/index.js';
import { sagasModule } from '../features/sagas/index.js';
import { liquidationAdminModule, liquidationInternalModule, liquidationVendorModule } from '../features/liquidation/index.js';
import { procurementAdminModule, procurementInternalModule, procurementVendorModule } from '../features/procurement/index.js';
import { productInfoAdminModule, productInfoVendorModule } from '../features/product-info/index.js';
import { scorecardAdminModule, scorecardVendorModule } from '../features/scorecard/index.js';
import { settlementInternalModule, settlementInvoiceModule, settlementModule, settlementVendorModule } from '../features/settlement/index.js';
import { tasksModule } from '../features/tasks/index.js';
import { teamModule } from '../features/team/index.js';

/**
 * vendor-service (D-77): vendor settlement first; vendor master, agreements and the vendor-facing
 * `/v1/vendor/*` routes. Gateway maps `/v1/admin/settlements/*`, `/v1/admin/vendors/*`, `/v1/vendor/*`
 * (except the narrower owners: ads, catalogue, stock, leads) and `/v1/vendor-applications/*` here.
 * `/internal/*` is never routed by the gateway.
 */
export const features: readonly ServiceModule[] = [
  auditModule,
  settlementModule,
  settlementInternalModule,
  // D-79 vendor platform
  profilesModule,
  masterAdminModule,
  masterVendorModule,
  tasksModule,
  sagasModule,
  linksModule,
  settlementVendorModule,
  settlementInvoiceModule,
  applicationsModule,
  applicationsAdminModule,
  applicationsVendorModule,
  agreementsAdminModule,
  agreementsVendorModule,
  licencesAdminModule,
  licencesVendorModule,
  vendorRegistryAdminModule,
  vendorRegistryModule,
  teamModule,
  scorecardAdminModule,
  scorecardVendorModule,
  productInfoAdminModule,
  productInfoVendorModule,
  catalogueAdminModule,
  catalogueVendorModule,
  procurementAdminModule,
  procurementVendorModule,
  procurementInternalModule,
  liquidationAdminModule,
  liquidationVendorModule,
  liquidationInternalModule,
  profilesInternalModule,
  insightsVendorModule,
];

/** Spec only (`/api-docs.json`); the gateway merges it into the single FarmX Swagger UI. */
export const createDocsOptions = (config: VendorConfig): DocsOptions => ({
  title: 'FarmX Vendor Service API',
  version: config.SERVICE_VERSION,
  description:
    'Vendor settlement (D-77): vendor terms, the payable ledger (one row per warehouse title event: TRANSFER, LOSS, REVERSAL), deductions, daily settlement runs per vendor at the IST cut-off with maker-checker and dual control, manual payouts against a UTR, reversals, immutable statements (PDF / CSV), encrypted payout accounts and KPIs. Money is integer paise.',
  tags: [
    { name: 'Health', description: 'Public liveness and readiness probes.' },
    {
      name: ADMIN_VENDORS_TAG,
      description: 'D-79 staff: vendor profiles (identity owner), licence coverage, master data, Unlinked advertisers links, Invite Vendor Admin, saga queue, tasks, backfill.',
    },
    { name: VENDOR_PORTAL_TAG, description: 'D-79 vendor portal (VENDOR users, own vendor only).' },
    { name: VENDOR_ONBOARDING_TAG, description: 'D-79 public onboarding: master data, applications, mobile OTP, resume link.' },
    {
      name: ADMIN_SETTLEMENT_TAG,
      description:
        'Finance staff: vendor terms, payables, deductions, runs (generate → submit → approve → dual → paid), reversals (Super Admin), statements, payees and KPIs.',
    },
  ],
});
