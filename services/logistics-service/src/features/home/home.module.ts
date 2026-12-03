import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { homeRoutes } from './home.routes.js';
import { HomeService } from './home.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    homeService: HomeService;
  }
}

/** Driver app home + help contacts. */
export const homeModule = defineModule({
  name: 'home',
  prefix: '/driver-app',
  register: (container) => {
    container.register({ homeService: asClass(HomeService).singleton() });
  },
  routes: homeRoutes,
});
