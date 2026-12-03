import type { DispatchTripChangedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

/** After the trip copy (same event, same tx): a reassignment / cancellation cancels the live pickup. */
export const createCustodyEventHandlers = ({
  custodyService,
}: Pick<Cradle, 'custodyService'>): EventHandlerMap => ({
  'dispatch.trip_changed.v1': (e, tx) =>
    custodyService.onTripChanged(tx, e.data as DispatchTripChangedV1, e.correlationId),
});
