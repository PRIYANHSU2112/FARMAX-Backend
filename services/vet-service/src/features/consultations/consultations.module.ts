import { defineModule } from '@farmx/common/server';
import type {
  PaymentVetServiceCapturedV1,
  PaymentVetServiceFailedV1,
  PaymentVetServiceRefundedV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { ConsultationsLifecycle } from './consultations.lifecycle.js';
import { ConsultationsRepository } from './consultations.repository.js';
import {
  consultationsAdminRoutes,
  consultationsDoctorRoutes,
  consultationsRoutes,
} from './consultations.routes.js';
import { ConsultationsService } from './consultations.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    consultationsRepository: ConsultationsRepository;
    consultationsLifecycle: ConsultationsLifecycle;
    consultationsService: ConsultationsService;
    consultationEventHandlers: EventHandlerMap;
  }
}

/** Payment outcomes of consultation fees (inside the inbox transaction; inbox dedups). */
const createConsultationEventHandlers = ({
  consultationsLifecycle,
}: Pick<Cradle, 'consultationsLifecycle'>): EventHandlerMap => ({
  'payment.vet_service_captured.v1': (event, tx) =>
    consultationsLifecycle.onCaptured(tx, event.data as PaymentVetServiceCapturedV1, event.id),
  'payment.vet_service_failed.v1': (event, tx) =>
    consultationsLifecycle.onFailed(tx, event.data as PaymentVetServiceFailedV1),
  'payment.vet_service_refunded.v1': (event, tx) =>
    consultationsLifecycle.onRefunded(tx, event.data as PaymentVetServiceRefundedV1),
});

/** Farmer app `/vet`: booking, instant queue, my consultations, order context. */
export const consultationsModule = defineModule({
  name: 'consultations',
  prefix: '/vet',
  register: (container) => {
    container.register({
      consultationsRepository: asClass(ConsultationsRepository).singleton(),
      consultationsLifecycle: asClass(ConsultationsLifecycle).singleton(),
      consultationsService: asClass(ConsultationsService).singleton(),
      consultationEventHandlers: asFunction(createConsultationEventHandlers).singleton(),
    });
  },
  routes: consultationsRoutes,
});

/** Doctor panel `/vet/doctor`: queue + sessions. */
export const consultationsDoctorModule = defineModule({
  name: 'consultations-doctor',
  prefix: '/vet/doctor',
  routes: consultationsDoctorRoutes,
});

/** Admin `/admin/vet`: consultations. */
export const consultationsAdminModule = defineModule({
  name: 'consultations-admin',
  prefix: '/admin/vet',
  routes: consultationsAdminRoutes,
});
