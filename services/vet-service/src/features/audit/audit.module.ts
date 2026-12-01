import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { AuditRepository } from './audit.repository.js';
import { AuditService } from './audit.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    auditRepository: AuditRepository;
    auditService: AuditService;
  }
}

/** Append-only audit trail; written by every feature inside its own transaction. */
export const auditModule = defineModule({
  name: 'audit',
  register: (container) => {
    container.register({
      auditRepository: asClass(AuditRepository).singleton(),
      auditService: asClass(AuditService).singleton(),
    });
  },
});
