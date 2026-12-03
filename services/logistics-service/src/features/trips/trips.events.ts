import type { DispatchTripAssetsReconciledV1, DispatchTripChangedV1 } from '@farmx/infra/events';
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
  'dispatch.trip_assets_reconciled.v1': (e, tx) => {
    const d = e.data as DispatchTripAssetsReconciledV1;
    return tripsService.assetsReconciled(
      tx,
      d.tripId,
      new Date(d.confirmedAt),
      d.lostAssetIds.length,
    );
  },
});
