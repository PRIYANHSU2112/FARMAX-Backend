import { defineModule } from '@farmx/common/server';
import type { OrderConfirmedV1, OrderStockReleaseV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { DispensingRepository } from './dispensing.repository.js';
import {
  dispensingAdminRoutes,
  dispensingInternalRoutes,
  dispensingRoutes,
} from './dispensing.routes.js';
import { DispensingService } from './dispensing.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    dispensingRepository: DispensingRepository;
    dispensingService: DispensingService;
    dispensingEventHandlers: EventHandlerMap;
  }
}

/** Order outcomes of Rx checkouts (inside the inbox transaction; inbox dedups). */
const createDispensingEventHandlers = ({
  dispensingService,
}: Pick<Cradle, 'dispensingService'>): EventHandlerMap => ({
  'order.confirmed.v1': (event, tx) =>
    dispensingService.onConfirmed(tx, event.data as OrderConfirmedV1),
  'order.cancelled.v1': (event, tx) =>
    dispensingService.onStockRelease(tx, event.data as OrderStockReleaseV1, event.id),
  'order.failed.v1': (event, tx) =>
    dispensingService.onStockRelease(tx, event.data as OrderStockReleaseV1, event.id),
  'order.rejected.v1': (event, tx) =>
    dispensingService.onStockRelease(tx, event.data as OrderStockReleaseV1, event.id),
});

/** Farmer `/vet`: add-to-cart. */
export const dispensingModule = defineModule({
  name: 'dispensing',
  prefix: '/vet',
  register: (container) => {
    container.register({
      dispensingRepository: asClass(DispensingRepository).singleton(),
      dispensingService: asClass(DispensingService).singleton(),
      dispensingEventHandlers: asFunction(createDispensingEventHandlers).singleton(),
    });
  },
  routes: dispensingRoutes,
});

/** Internal `/internal/vet`: Rx reservations for order-service checkout. */
export const dispensingInternalModule = defineModule({
  name: 'dispensing-internal',
  prefix: '/internal/vet',
  routes: dispensingInternalRoutes,
});

/** Admin `/admin/vet`: dispense exceptions + substitutions. */
export const dispensingAdminModule = defineModule({
  name: 'dispensing-admin',
  prefix: '/admin/vet',
  routes: dispensingAdminRoutes,
});
