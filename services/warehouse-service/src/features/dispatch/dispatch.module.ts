import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

import { DispatchCourier } from './dispatch.courier.js';
import { DriverDispatch } from './dispatch.driver.js';
import { createDispatchEventHandlers } from './dispatch.events.js';
import { DispatchFleet } from './dispatch.fleet.js';
import { DispatchFlow } from './dispatch.flow.js';
import { dispatchInternalRoutes } from './dispatch.internal.routes.js';
import { DispatchRepository } from './dispatch.repository.js';
import { dispatchRoutes } from './dispatch.routes.js';
import { DispatchService } from './dispatch.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    dispatchRepository: DispatchRepository;
    dispatchService: DispatchService;
    /** D-75 W11 wizard: board, checklist, scan-out, gate link, depart gates. */
    dispatchFlow: DispatchFlow;
    /** D-75 W11.11 courier consignments. */
    dispatchCourier: DispatchCourier;
    /** D-75 W18 fleet: board, load plan, closure, running cost, maintenance. */
    dispatchFleet: DispatchFleet;
    /** D-67 driver app (manifest, deliveries, pings, completion) for logistics-service. */
    driverDispatch: DriverDispatch;
    /** D-67: logistics-service eligibility → driver / vehicle flags. */
    dispatchEventHandlers: EventHandlerMap;
  }
}

/** D-57b dispatch (routes, fleet, trips, W3.08, W3.19): warehouse panel `/wms/*`. */
export const dispatchModule = defineModule({
  name: 'dispatch',
  prefix: '/wms',
  register: (container) => {
    container.register({
      dispatchRepository: asClass(DispatchRepository).singleton(),
      dispatchService: asClass(DispatchService).singleton(),
      dispatchFlow: asClass(DispatchFlow).singleton(),
      dispatchCourier: asClass(DispatchCourier).singleton(),
      dispatchFleet: asClass(DispatchFleet).singleton(),
      driverDispatch: asClass(DriverDispatch).singleton(),
      dispatchEventHandlers: asFunction(createDispatchEventHandlers).singleton(),
    });
  },
  routes: dispatchRoutes('panel'),
});

/** Same handlers on the admin panel (`/admin/wms/*`, GLOBAL). */
export const dispatchAdminModule = defineModule({
  name: 'dispatch-admin',
  prefix: '/admin/wms',
  routes: dispatchRoutes('admin'),
});

/** D-67 `/internal/wms/driver/*`: logistics-service resync, lookups and driver-app calls (service token). */
export const dispatchInternalModule = defineModule({
  name: 'dispatch-internal',
  prefix: '/internal/wms/driver',
  routes: dispatchInternalRoutes,
});
