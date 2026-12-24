import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { SyncChecks } from './sync.checks.js';
import { SyncDrafts } from './sync.drafts.js';
import { SyncRepository } from './sync.repository.js';
import { syncInternalRoutes, syncRoutes } from './sync.routes.js';
import { SyncService } from './sync.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    syncRepository: SyncRepository;
    syncService: SyncService;
    syncChecks: SyncChecks;
    syncDrafts: SyncDrafts;
  }
}

export type { GatewaySummary, StaffRow } from './sync.types.js';

/** Reads the owner services, posts their records, and keeps the "Needs attention" list. */
export const syncModule = defineModule({
  name: 'sync',
  prefix: '/admin/accounting',
  register: (container) => {
    container.register({
      syncRepository: asClass(SyncRepository).singleton(),
      syncService: asClass(SyncService).singleton(),
      syncChecks: asClass(SyncChecks).singleton(),
      syncDrafts: asClass(SyncDrafts).singleton(),
    });
  },
  routes: syncRoutes,
});

/** `POST /internal/accounting/drafts`. */
export const syncInternalModule = defineModule({
  name: 'sync-internal',
  prefix: '/internal/accounting',
  register: () => undefined,
  routes: syncInternalRoutes,
});
