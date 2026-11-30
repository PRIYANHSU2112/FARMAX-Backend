import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { RealtimeRepository } from './realtime.repository.js';
import { RealtimeService } from './realtime.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    realtimeRepository: RealtimeRepository;
    realtimeService: RealtimeService;
  }
}

/** The transactional realtime outbox + relay (no routes). */
export const realtimeModule = defineModule({
  name: 'realtime',
  register: (container) => {
    container.register({
      realtimeRepository: asClass(RealtimeRepository).singleton(),
      realtimeService: asClass(RealtimeService)
        .singleton()
        .disposer((s) => s.stop()),
    });
  },
});
