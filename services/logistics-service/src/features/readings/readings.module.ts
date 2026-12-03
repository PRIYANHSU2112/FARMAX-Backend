import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ReadingsRepository } from './readings.repository.js';
import { ReadingsService } from './readings.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    readingsRepository: ReadingsRepository;
    readingsService: ReadingsService;
  }
}

/** Cold-chain logger readings (used by custody and, Phase 4, delivery handover). */
export const readingsModule = defineModule({
  name: 'readings',
  register: (container) => {
    container.register({
      readingsRepository: asClass(ReadingsRepository).singleton(),
      readingsService: asClass(ReadingsService).singleton(),
    });
  },
});
