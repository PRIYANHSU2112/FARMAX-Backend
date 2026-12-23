import type { DocsOptions, ServiceModule } from '@farmx/common/server';

import type { AccountingConfig } from '../config/index.js';
import { ACCOUNTING_TAG } from '../docs/shared.js';
import { accountsModule } from '../features/accounts/index.js';
import { auditModule } from '../features/audit/index.js';
import { booksModule } from '../features/books/index.js';
import { documentsModule } from '../features/documents/index.js';
import { itemsModule } from '../features/items/index.js';
import { ledgerModule } from '../features/ledger/index.js';
import { rulesModule } from '../features/rules/index.js';
import { syncInternalModule, syncModule } from '../features/sync/index.js';
import { vouchersModule } from '../features/vouchers/index.js';

/** accounting-service: the general ledger. Gateway maps `/v1/admin/accounting/*` here. */
export const features: readonly ServiceModule[] = [
  auditModule,
  ledgerModule,
  accountsModule,
  vouchersModule,
  booksModule,
  rulesModule,
  itemsModule,
  documentsModule,
  syncModule,
  syncInternalModule,
];

/** Spec only (`/api-docs.json`); the gateway merges it into the single FarmX Swagger UI. */
export const createDocsOptions = (config: AccountingConfig): DocsOptions => ({
  title: 'FarmX Accounting Service API',
  version: config.SERVICE_VERSION,
  description:
    'Double-entry books in integer paise: chart of accounts, parties, journals, general ledger, manual journals and opening balances with a second approver, month lock and reopening, and Rebuild while the books are in test mode. Posted entries never change.',
  tags: [
    { name: 'Health', description: 'Public liveness and readiness probes.' },
    {
      name: ACCOUNTING_TAG,
      description: 'Finance staff, and the Chartered Accountant (read-only).',
    },
  ],
});
