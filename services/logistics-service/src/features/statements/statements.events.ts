import type { DispatchTripAssetsReconciledV1, PayoutStatusChangedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

/** Payout results (payment-service) and lost shippers (after the trip copy, same tx). */
export const createStatementsEventHandlers = ({
  statementsService,
}: Pick<Cradle, 'statementsService'>): EventHandlerMap => ({
  'payout.status_changed.v1': (e, tx) =>
    statementsService.onPayoutStatus(tx, e.data as PayoutStatusChangedV1, e.correlationId),
  'dispatch.trip_assets_reconciled.v1': (e, tx) =>
    statementsService.onAssetsReconciled(
      tx,
      e.data as DispatchTripAssetsReconciledV1,
      e.correlationId,
    ),
});
