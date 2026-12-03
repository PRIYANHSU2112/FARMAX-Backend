import type { DispatchTripAssetsReconciledV1, DispatchTripChangedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { type EventHandlerMap, emitLogisticsEvent } from '../../adapters/events.js';

/** `dispatch.trip_changed.v1` → trip read copy (late or repeated snapshots are ignored). */
export const createTripsEventHandlers = ({
  tripsService,
  driversService,
}: Pick<Cradle, 'tripsService' | 'driversService'>): EventHandlerMap => ({
  'dispatch.trip_changed.v1': async (e, tx) => {
    const s = e.data as DispatchTripChangedV1;
    const prev = await tripsService.find(s.tripId);
    if (!(await tripsService.apply(tx, s))) return;
    await tripsService.forget(s.tripId);
    // A new assignment of an open trip → "New trip" push to the app driver (D-67 Phase 8).
    const assigned =
      s.driverId !== null &&
      (s.status === 'PLANNED' || s.status === 'LOADING') &&
      (prev?.assignmentVersion !== s.assignmentVersion || prev.driverId !== s.driverId);
    if (!assigned || s.driverId === null) return;
    const userId = await driversService.userIdOf(s.driverId, tx);
    if (userId !== null)
      await emitLogisticsEvent(
        tx,
        'logistics.trip_assigned.v1',
        {
          tripId: s.tripId,
          tripNo: s.tripNo,
          driverId: s.driverId,
          userId,
          warehouseId: s.warehouseId,
          plannedDepartAt: s.plannedDepartAt,
          at: new Date().toISOString(),
        },
        e.correlationId,
      );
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
