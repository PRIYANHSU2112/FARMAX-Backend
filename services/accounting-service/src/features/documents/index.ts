import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { DocumentsRepository } from './documents.repository.js';
import { documentsRoutes } from './documents.routes.js';
import { DocumentsService } from './documents.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    documentsRepository: DocumentsRepository;
    documentsService: DocumentsService;
  }
}

export {
  OPEN_ACCOUNT,
  type DocumentInput,
  type DocumentLine,
  type DocumentRow,
  type DocumentType,
} from './documents.repository.js';
export type { OpenItem, BillChoice } from './documents.service.js';

/** The registers (sales, purchases, …) and the read-only details behind every ledger line. */
export const documentsModule = defineModule({
  name: 'documents',
  prefix: '/admin/accounting',
  register: (container) => {
    container.register({
      documentsRepository: asClass(DocumentsRepository).singleton(),
      documentsService: asClass(DocumentsService).singleton(),
    });
  },
  routes: documentsRoutes,
});
