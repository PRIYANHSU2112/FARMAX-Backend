import { defineModule } from '@farmx/common/server';
import type { Cradle } from '@fastify/awilix';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { indexingEventHandlers } from './indexing.events.js';
import { IndexingRepository } from './indexing.repository.js';
import { indexingAdminRoutes } from './indexing.routes.js';
import { IndexingService } from './indexing.service.js';
import { IndexStore } from './indexing.store.js';
import { IndexWorker } from './indexing.worker.js';

declare module '@fastify/awilix' {
  interface Cradle {
    indexingRepository: IndexingRepository;
    indexStore: IndexStore;
    indexingService: IndexingService;
    /** Bootstrap + state refresh (every replica) and the worker loops (WORKER_ENABLED). */
    indexWorker: IndexWorker;
    indexingEventHandlers: EventHandlerMap;
  }
}

/** D-66 indexing: event → task → owner read → OpenSearch; admin `/admin/search`. */
export const indexingModule = defineModule({
  name: 'indexing',
  prefix: '/admin/search',
  register: (container) => {
    container.register({
      indexingRepository: asClass(IndexingRepository).singleton(),
      indexStore: asFunction(
        ({ openSearch, embedder, logger }: Cradle) =>
          new IndexStore({ openSearch, embedder, logger }),
      ).singleton(),
      indexingService: asFunction((cradle: Cradle) => new IndexingService(cradle)).singleton(),
      indexWorker: asFunction(
        (c: Cradle) =>
          new IndexWorker({
            indexingRepository: c.indexingRepository,
            indexStore: c.indexStore,
            ownerClient: c.ownerClient,
            embedder: c.embedder,
            metrics: c.metrics,
            logger: c.logger,
          }),
      )
        .singleton()
        .disposer((worker) => worker.stop()),
      indexingEventHandlers: asFunction(({ indexingRepository }: Cradle) =>
        indexingEventHandlers(indexingRepository),
      ).singleton(),
    });
  },
  routes: indexingAdminRoutes,
});
