import type { DocsOptions, ServiceModule } from '@farmx/common/server';

import type { WalletConfig } from '../config/index.js';
import { accountingInternalModule } from '../features/accounting/index.js';
import { ADMIN_WALLET_TAG, adjustmentsModule } from '../features/adjustments/index.js';
import { auditModule } from '../features/audit/index.js';
import { checksModule } from '../features/checks/index.js';
import { consoleModule } from '../features/console/index.js';
import { WALLET_TAG, ledgerModule } from '../features/ledger/index.js';
import {
  ADMIN_MEMBERSHIP_TAG,
  MEMBERSHIP_TAG,
  membershipAdminModule,
  membershipInternalModule,
  membershipModule,
} from '../features/membership/index.js';
import {
  ADMIN_REFERRALS_TAG,
  REFERRALS_TAG,
  referralsAdminModule,
  referralsModule,
} from '../features/referrals/index.js';
import { purchasesInternalModule } from '../features/purchases/index.js';
import { REWARDS_TAG, rewardsModule } from '../features/rewards/index.js';
import { settingsModule } from '../features/settings/index.js';
import { statementsModule } from '../features/statements/index.js';
import { TOPUPS_TAG, topupsModule } from '../features/topups/index.js';

/**
 * wallet-service (D-54): the ONLY service that writes the wallet ledger. Gateway maps
 *   /v1/wallet/*   → /wallet/*   customers (own wallet)
 *   /v1/rewards/*  → /rewards/*  customers (own reward points)
 *   /v1/admin/wallet/* → /admin/wallet/*  staff (wallets, adjustments, ledger checks, settings)
 *   /v1/membership/*, /v1/referrals/*  customers (D-71 tiers, Refer & Earn)
 *   /v1/admin/membership/*, /v1/admin/referrals/*  staff (D-71)
 * Consumes payment.topup_*.v1 + payment.refund_processed.v1 (payment-service) and
 * order.delivered.v1 (F1). `/internal/*` is never routed by the gateway.
 */
export const features: readonly ServiceModule[] = [
  auditModule,
  settingsModule,
  ledgerModule,
  rewardsModule,
  topupsModule,
  purchasesInternalModule,
  statementsModule,
  adjustmentsModule,
  checksModule,
  consoleModule,
  membershipModule,
  membershipAdminModule,
  membershipInternalModule,
  referralsModule,
  referralsAdminModule,
  accountingInternalModule,
];

/** Spec only (`/api-docs.json`); the gateway merges it into the single FarmX Swagger UI. */
export const createDocsOptions = (config: WalletConfig): DocsOptions => ({
  title: 'FarmX Wallet Service API',
  version: config.SERVICE_VERSION,
  description:
    'Closed-loop customer wallet on a double-entry, append-only PostgreSQL ledger (integer paise, idempotent, row-locked). No transfer or withdrawal.',
  tags: [
    { name: 'Health', description: 'Public liveness and readiness probes.' },
    { name: WALLET_TAG, description: 'Customer: balance and the last 7 days.' },
    {
      name: TOPUPS_TAG,
      description: 'Customer: Add Money (UPI, Net Banking, Card) and the success modal.',
    },
    {
      name: REWARDS_TAG,
      description: 'Customer: points summary, Points Ledger, convert points to wallet money.',
    },
    {
      name: MEMBERSHIP_TAG,
      description: 'Customer: tier, progress, benefits and the lapse modal (D-71).',
    },
    {
      name: REFERRALS_TAG,
      description: 'Customer: Refer & Earn code, claim and referrals (D-71).',
    },
    {
      name: ADMIN_MEMBERSHIP_TAG,
      description: 'Staff: program versions (publish by a second person), accounts, backfill.',
    },
    {
      name: ADMIN_REFERRALS_TAG,
      description: 'Staff: referrals, ON_HOLD review, code disable.',
    },
    {
      name: ADMIN_WALLET_TAG,
      description:
        'Staff: wallets, journals, freeze, manual adjustments (two-person approval), ledger checks, rules.',
    },
  ],
});
