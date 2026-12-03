import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { AuditRepository } from './audit.repository.js';
import { auditRoutes } from './audit.routes.js';
import { AuditService } from './audit.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    auditRepository: AuditRepository;
    auditService: AuditService;
  }
}

/** Append-only audit: admin panel `/admin/logistics/audit` (GLOBAL). */
export const auditModule = defineModule({
  name: 'audit',
  prefix: '/admin/logistics',
  register: (container) => {
    container.register({
      auditRepository: asClass(AuditRepository).singleton(),
      auditService: asClass(AuditService).singleton(),
    });
  },
  routes: auditRoutes,
});
