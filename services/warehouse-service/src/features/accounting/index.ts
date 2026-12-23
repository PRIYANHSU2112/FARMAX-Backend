// Public API of the accounting feature (D-78 D5 supplier invoices). Other features import ONLY from here.
export {
  accountingAdminModule,
  accountingInternalModule,
  accountingModule,
} from './accounting.module.js';
export { ACCOUNTING_AREA } from './accounting.docs.js';
export type { AccountingService } from './accounting.service.js';
