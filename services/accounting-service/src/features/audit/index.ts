import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { AuditRepository } from './audit.repository.js';
import { auditRoutes } from './audit.routes.js';

declare module '@fastify/awilix' {
  interface Cradle {
    auditRepository: AuditRepository;
  }
}

export { historyDoc } from './audit.routes.js';

/** acc_audit_log: written by every feature inside its own transaction, read on the Audit trail page. */
export const auditModule = defineModule({
  name: 'audit',
  prefix: '/admin/accounting',
  register: (container) => {
    container.register({ auditRepository: asClass(AuditRepository).singleton() });
  },
  routes: auditRoutes,
});
