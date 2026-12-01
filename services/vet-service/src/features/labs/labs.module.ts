import { defineModule } from '@farmx/common/server';
import type {
  PaymentVetServiceCapturedV1,
  PaymentVetServiceFailedV1,
  PaymentVetServiceRefundedV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { LabsCatalog } from './labs.catalog.js';
import { LabsOperations } from './labs.operations.js';
import { LabsRepository } from './labs.repository.js';
import { labsAdminRoutes, labsDoctorRoutes, labsRoutes } from './labs.routes.js';
import { LabsService } from './labs.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    labsRepository: LabsRepository;
    labsService: LabsService;
    labsCatalog: LabsCatalog;
    labsOperations: LabsOperations;
    labsEventHandlers: EventHandlerMap;
  }
}

/** Payment outcomes of lab bookings (referenceType LAB_BOOKING; consultations ignore them). */
const createLabsEventHandlers = ({
  labsService,
}: Pick<Cradle, 'labsService'>): EventHandlerMap => ({
  'payment.vet_service_captured.v1': (event, tx) =>
    labsService.onCaptured(tx, event.data as PaymentVetServiceCapturedV1, event.id),
  'payment.vet_service_failed.v1': (event, tx) =>
    labsService.onFailed(tx, event.data as PaymentVetServiceFailedV1),
  'payment.vet_service_refunded.v1': (event, tx) =>
    labsService.onRefunded(tx, event.data as PaymentVetServiceRefundedV1),
});

/** Farmer `/vet`: lab tests. */
export const labsModule = defineModule({
  name: 'labs',
  prefix: '/vet',
  register: (container) => {
    container.register({
      labsRepository: asClass(LabsRepository).singleton(),
      labsService: asClass(LabsService).singleton(),
      labsCatalog: asClass(LabsCatalog).singleton(),
      labsOperations: asClass(LabsOperations).singleton(),
      labsEventHandlers: asFunction(createLabsEventHandlers).singleton(),
    });
  },
  routes: labsRoutes,
});

/** Doctor `/vet/doctor`: lab requests. */
export const labsDoctorModule = defineModule({
  name: 'labs-doctor',
  prefix: '/vet/doctor',
  routes: labsDoctorRoutes,
});

/** Admin `/admin/vet`: lab catalog, slots, bookings, results. */
export const labsAdminModule = defineModule({
  name: 'labs-admin',
  prefix: '/admin/vet',
  routes: labsAdminRoutes,
});
