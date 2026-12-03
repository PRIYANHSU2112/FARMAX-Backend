import type {
  DispatchDriverChangedV1,
  DispatchVehicleChangedV1,
  UserDeletedV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

/**
 * After the drivers projection (same event, same tx): documents follow the owner's home warehouse,
 * eligibility is rechecked (a new profile gets its first reasons; a refrigerated change moves cold
 * eligibility), and a deleted account loses every document.
 */
export const createDocumentsEventHandlers = ({
  documentsService,
}: Pick<Cradle, 'documentsService'>): EventHandlerMap => ({
  'dispatch.driver_changed.v1': (e, tx) => {
    const s = e.data as DispatchDriverChangedV1;
    return documentsService.ownerChanged(tx, 'DRIVER', s.driverId, s.warehouseId, e.correlationId);
  },
  'dispatch.vehicle_changed.v1': (e, tx) => {
    const s = e.data as DispatchVehicleChangedV1;
    return documentsService.ownerChanged(
      tx,
      'VEHICLE',
      s.vehicleId,
      s.warehouseId,
      e.correlationId,
    );
  },
  'user.deleted.v1': (e, tx) =>
    documentsService.forgetUser(tx, (e.data as UserDeletedV1).userId, e.correlationId),
});
