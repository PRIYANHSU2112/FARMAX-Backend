import type { DocsOptions, ServiceModule } from '@farmx/common/server';

import type { VendorConfig } from '../config/index.js';
import { ADMIN_SETTLEMENT_TAG } from '../docs/shared.js';
import { auditModule } from '../features/audit/index.js';
import { settlementInternalModule, settlementModule } from '../features/settlement/index.js';

/**
 * vendor-service (D-77): vendor settlement first; vendor master, agreements and the vendor-facing
 * `/v1/vendor/*` routes land here later. Gateway maps `/v1/admin/settlements/*` →
 * `/admin/settlements/*`. `/internal/*` is never routed by the gateway.
 */
export const features: readonly ServiceModule[] = [auditModule, settlementModule, settlementInternalModule];

/** Spec only (`/api-docs.json`); the gateway merges it into the single FarmX Swagger UI. */
export const createDocsOptions = (config: VendorConfig): DocsOptions => ({
  title: 'FarmX Vendor Service API',
  version: config.SERVICE_VERSION,
  description:
    'Vendor settlement (D-77): vendor terms, the payable ledger (one row per warehouse title event: TRANSFER, LOSS, REVERSAL), deductions, daily settlement runs per vendor at the IST cut-off with maker-checker and dual control, manual payouts against a UTR, reversals, immutable statements (PDF / CSV), encrypted payout accounts and KPIs. Money is integer paise.',
  tags: [
    { name: 'Health', description: 'Public liveness and readiness probes.' },
    {
      name: ADMIN_SETTLEMENT_TAG,
      description:
        'Finance staff: vendor terms, payables, deductions, runs (generate → submit → approve → dual → paid), reversals (Super Admin), statements, payees and KPIs.',
    },
  ],
});
