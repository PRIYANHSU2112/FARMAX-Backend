import { defineModule } from '@farmx/common/server';
import type { UserDeletedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { AssistantRepository } from './assistant.repository.js';
import { assistantRoutes } from './assistant.routes.js';
import { AssistantService } from './assistant.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    assistantRepository: AssistantRepository;
    /** Turns + hourly retention purge (started by server.ts). */
    assistantService: AssistantService;
    assistantEventHandlers: EventHandlerMap;
  }
}

/** D-70 farmer assistant: `/assistant` (customers). */
export const assistantModule = defineModule({
  name: 'assistant',
  prefix: '/assistant',
  register: (container) => {
    container.register({
      assistantRepository: asClass(AssistantRepository).singleton(),
      assistantService: asFunction((cradle: Cradle) => new AssistantService(cradle))
        .singleton()
        .disposer((service) => {
          service.stop();
        }),
      // Account deletion: the user's conversations and turns are deleted.
      assistantEventHandlers: asFunction(({ assistantRepository }: Cradle): EventHandlerMap => ({
        'user.deleted.v1': async (event, tx) => {
          await assistantRepository.deleteAllForUser((event.data as UserDeletedV1).userId, tx);
        },
      })).singleton(),
    });
  },
  routes: assistantRoutes,
});
