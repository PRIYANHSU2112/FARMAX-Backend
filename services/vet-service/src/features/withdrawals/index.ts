// Public API of the withdrawals feature. Other features import ONLY from here.
export { WITHDRAWALS_AREA, WithdrawalListSchema } from './withdrawals.docs.js';
export {
  withdrawalsAdminModule,
  withdrawalsDoctorModule,
  withdrawalsModule,
} from './withdrawals.module.js';
export { WITHDRAWAL_STATUSES, courseState } from './withdrawals.rules.js';
export type { WithdrawalsService } from './withdrawals.service.js';
