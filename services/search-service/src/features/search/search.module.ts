import { defineModule } from '@farmx/common/server';
import type { UserDeletedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { QueryLog } from './search.query-log.js';
import { SearchRepository } from './search.repository.js';
import { searchAdminRoutes, searchRoutes } from './search.routes.js';
import { SearchService } from './search.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    searchRepository: SearchRepository;
    searchService: SearchService;
    /** Batched query logging + retention (started by server.ts). */
    queryLog: QueryLog;
    searchEventHandlers: EventHandlerMap;
  }
}

/** D-66 search: `/search` (public / customer / staff) + history. */
export const searchModule = defineModule({
  name: 'search',
  register: (container) => {
    container.register({
      searchRepository: asClass(SearchRepository).singleton(),
      queryLog: asFunction(
        ({ searchRepository, metrics, logger }: Cradle) =>
          new QueryLog({ searchRepository, metrics, logger }),
      )
        .singleton()
        .disposer((log) => log.stop()),
      searchService: asFunction((cradle: Cradle) => new SearchService(cradle)).singleton(),
      // Account deletion: the user's searches stay for analytics without the user id.
      searchEventHandlers: asFunction(({ searchRepository }: Cradle): EventHandlerMap => ({
        'user.deleted.v1': async (event, tx) => {
          await searchRepository.forget((event.data as UserDeletedV1).userId, tx);
        },
      })).singleton(),
    });
  },
  routes: searchRoutes,
});

/** `/admin/search/analytics` (GLOBAL `search.admin`). */
export const searchAdminModule = defineModule({
  name: 'search-admin',
  prefix: '/admin/search',
  routes: searchAdminRoutes,
});
