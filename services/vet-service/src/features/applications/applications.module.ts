import { defineModule } from '@farmx/common/server';
import type { UserDeletedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

import { ApplicationsRepository } from './applications.repository.js';
import { applicationsAdminRoutes, applicationsAppRoutes } from './applications.routes.js';
import { ApplicationsService } from './applications.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    applicationsRepository: ApplicationsRepository;
    applicationsService: ApplicationsService;
    applicationsEventHandlers: EventHandlerMap;
  }
}

/** D-81: a deleted account's applications lose their contact data (DPDP). */
const createApplicationsEventHandlers = ({
  applicationsService,
}: Pick<Cradle, 'applicationsService'>): EventHandlerMap => ({
  'user.deleted.v1': (event, tx) =>
    applicationsService.onAccountDeleted(tx, event.data as UserDeletedV1),
});

/** `/vet`: FarmX Vet app onboarding (D-81) + the farmer app's D-63 application routes. */
export const applicationsModule = defineModule({
  name: 'applications',
  prefix: '/vet',
  register: (container) => {
    container.register({
      applicationsRepository: asClass(ApplicationsRepository).singleton(),
      applicationsService: asClass(ApplicationsService).singleton(),
      applicationsEventHandlers: asFunction(createApplicationsEventHandlers).singleton(),
    });
  },
  routes: applicationsAppRoutes,
});

/** Admin `/admin/vet/applications` (claim, changes, approve, reject) + `/admin/vet/invites`. */
export const applicationsAdminModule = defineModule({
  name: 'applications-admin',
  prefix: '/admin/vet',
  routes: applicationsAdminRoutes,
});
