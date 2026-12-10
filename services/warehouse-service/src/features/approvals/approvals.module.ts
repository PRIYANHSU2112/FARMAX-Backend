import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ApprovalsRepository } from './approvals.repository.js';
import { approvalsRoutes } from './approvals.routes.js';
import { ApprovalsService } from './approvals.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    approvalsRepository: ApprovalsRepository;
    approvalsService: ApprovalsService;
  }
}

/** D-74 approval matrix: admin panel `/admin/wms/approval-rules`. */
export const approvalsModule = defineModule({
  name: 'approvals',
  prefix: '/admin/wms',
  register: (container) => {
    container.register({
      approvalsRepository: asClass(ApprovalsRepository).singleton(),
      approvalsService: asClass(ApprovalsService).singleton(),
    });
  },
  routes: approvalsRoutes,
});
