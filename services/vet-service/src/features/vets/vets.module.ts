import { defineModule } from '@farmx/common/server';
import type { UserDeletedV1, UserStatusChangedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

import { VetsRepository } from './vets.repository.js';
import { vetsAdminRoutes, vetsDoctorRoutes } from './vets.routes.js';
import { VetsService } from './vets.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    vetsRepository: VetsRepository;
    vetsService: VetsService;
    vetsEventHandlers: EventHandlerMap;
  }
}

/** D-81: the linked account's status / deletion (auth events) decide the vet's hold. */
const createVetsEventHandlers = ({
  vetsService,
}: Pick<Cradle, 'vetsService'>): EventHandlerMap => ({
  'user.status_changed.v1': (event, tx) =>
    vetsService.onAccountStatus(tx, event.data as UserStatusChangedV1),
  'user.deleted.v1': (event, tx) => vetsService.onAccountDeleted(tx, event.data as UserDeletedV1),
});

/** Admin `/admin/vet/vets`: profiles, verification, documents. */
export const vetsModule = defineModule({
  name: 'vets',
  prefix: '/admin/vet',
  register: (container) => {
    container.register({
      vetsRepository: asClass(VetsRepository).singleton(),
      vetsService: asClass(VetsService).singleton(),
      vetsEventHandlers: asFunction(createVetsEventHandlers).singleton(),
    });
  },
  routes: vetsAdminRoutes,
});

/** Doctor `/vet/doctor/me…`: own profile and presence. */
export const vetsDoctorModule = defineModule({
  name: 'vets-doctor',
  prefix: '/vet/doctor',
  routes: vetsDoctorRoutes,
});
