import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ItemsRepository } from './items.repository.js';
import { itemsRoutes } from './items.routes.js';

declare module '@fastify/awilix' {
  interface Cradle {
    itemsRepository: ItemsRepository;
  }
}

/** HSN, GST rate, unit code and vendor rate per product (read-only; the catalogue owns them). */
export const itemsModule = defineModule({
  name: 'items',
  prefix: '/admin/accounting',
  register: (container) => {
    container.register({ itemsRepository: asClass(ItemsRepository).singleton() });
  },
  routes: itemsRoutes,
});
