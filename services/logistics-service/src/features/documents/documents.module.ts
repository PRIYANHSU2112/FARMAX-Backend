import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { createDocumentsEventHandlers } from './documents.events.js';
import { DocumentsRepository } from './documents.repository.js';
import { documentsRoutes, driverDocumentsRoutes } from './documents.routes.js';
import { DocumentsService } from './documents.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    documentsRepository: DocumentsRepository;
    documentsService: DocumentsService;
    documentsEventHandlers: EventHandlerMap;
  }
}

/** Driver app `/driver-app/documents`. */
export const driverDocumentsModule = defineModule({
  name: 'driver-app-documents',
  prefix: '/driver-app',
  register: (container) => {
    container.register({
      documentsRepository: asClass(DocumentsRepository).singleton(),
      documentsService: asClass(DocumentsService).singleton(),
      documentsEventHandlers: asFunction(createDocumentsEventHandlers).singleton(),
    });
  },
  routes: driverDocumentsRoutes,
});

/** Warehouse panel `/logistics/documents` (scoped). */
export const documentsModule = defineModule({
  name: 'documents',
  prefix: '/logistics',
  routes: documentsRoutes('panel'),
});

/** Admin panel `/admin/logistics/documents` (GLOBAL), same handlers. */
export const documentsAdminModule = defineModule({
  name: 'documents-admin',
  prefix: '/admin/logistics',
  routes: documentsRoutes('admin'),
});
