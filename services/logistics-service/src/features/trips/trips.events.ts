import type { DispatchTripChangedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

/** `dispatch.trip_changed.v1` → trip read copy (late or repeated snapshots are ignored). */
export const createTripsEventHandlers = ({
  tripsService,
}: Pick<Cradle, 'tripsService'>): EventHandlerMap => ({
  'dispatch.trip_changed.v1': async (e, tx) => {
    const s = e.data as DispatchTripChangedV1;
    if (await tripsService.apply(tx, s)) await tripsService.forget(s.tripId);
  },
});
