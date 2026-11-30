import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { IdempotencyRepository } from './idempotency.repository.js';
import { IdempotencyService } from './idempotency.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    idempotencyRepository: IdempotencyRepository;
    idempotencyService: IdempotencyService;
  }
}

/** Generic Idempotency-Key store used by every idempotent write. */
export const idempotencyModule = defineModule({
  name: 'idempotency',
  register: (container) => {
    container.register({
      idempotencyRepository: asClass(IdempotencyRepository).singleton(),
      idempotencyService: asClass(IdempotencyService).singleton(),
    });
  },
});
