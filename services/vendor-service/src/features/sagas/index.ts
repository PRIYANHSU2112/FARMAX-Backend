// Public API of the sagas feature (D-79 cross-service runs: approval, advertiser link, invite).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { SagasRepository } from './sagas.repository.js';
import { sagasAdminRoutes } from './sagas.routes.js';
import { SagasService } from './sagas.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    sagasRepository: SagasRepository;
    sagasService: SagasService;
  }
}

export const sagasModule = defineModule({
  name: 'vendor-sagas',
  prefix: '/admin/vendors/sagas',
  register: (container) => {
    container.register({ sagasRepository: asClass(SagasRepository).singleton(), sagasService: asClass(SagasService).singleton() });
  },
  routes: sagasAdminRoutes,
});

export type { SagaRow } from './sagas.repository.js';
export type { SagaKind, StepCtx, StepDef } from './sagas.kinds.js';
export { advertiserOf, type AdvertiserFacts } from './sagas.kinds.js';
export { sagaSchema } from './sagas.routes.js';
