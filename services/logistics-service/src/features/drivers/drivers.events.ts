import type {
  DispatchDriverChangedV1,
  DispatchVehicleChangedV1,
  UserDeletedV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

/**
 * Fleet projection (warehouse snapshots, highest version wins) and DPDP account deletion.
 * Runs BEFORE the documents handlers of the same events (eligibility reads the new projection).
 */
export const createDriversEventHandlers = ({
  driversService,
}: Pick<Cradle, 'driversService'>): EventHandlerMap => ({
  'dispatch.driver_changed.v1': async (e, tx) => {
    await driversService.applyDriverSnapshot(tx, e.data as DispatchDriverChangedV1);
  },
  'dispatch.vehicle_changed.v1': async (e, tx) => {
    await driversService.applyVehicleSnapshot(tx, e.data as DispatchVehicleChangedV1);
  },
  'user.deleted.v1': (e, tx) => driversService.forgetUser(tx, (e.data as UserDeletedV1).userId),
});
