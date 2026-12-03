import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ChecklistsRepository } from './checklists.repository.js';
import { checklistsRoutes } from './checklists.routes.js';
import { ChecklistsService } from './checklists.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    checklistsRepository: ChecklistsRepository;
    checklistsService: ChecklistsService;
  }
}

/** Start-of-shift checklist templates: admin panel `/admin/logistics/checklist-templates`. */
export const checklistsModule = defineModule({
  name: 'checklists',
  prefix: '/admin/logistics',
  register: (container) => {
    container.register({
      checklistsRepository: asClass(ChecklistsRepository).singleton(),
      checklistsService: asClass(ChecklistsService).singleton(),
    });
  },
  routes: checklistsRoutes,
});
