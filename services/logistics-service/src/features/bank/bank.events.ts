import type { FundAccountStatusChangedV1, UserDeletedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

/** Penny-drop results from payment-service; account deletion (after the drivers projection). */
export const createBankEventHandlers = ({
  bankService,
  driversService,
}: Pick<Cradle, 'bankService' | 'driversService'>): EventHandlerMap => ({
  'payout.fund_account_status_changed.v1': async (e, tx) => {
    const d = e.data as FundAccountStatusChangedV1;
    if (d.ownerType === 'DRIVER')
      await bankService.applyValidation(
        tx,
        d.fundAccountId,
        d.status,
        d.failureReason,
        e.correlationId,
      );
  },
  'user.deleted.v1': async (e, tx) => {
    const driverId = await driversService.driverIdOfUser(tx, (e.data as UserDeletedV1).userId);
    if (driverId !== null) await bankService.forgetDriver(tx, driverId);
  },
});
