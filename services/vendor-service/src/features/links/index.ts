// Public API of the links feature (D-79: unlinked advertisers, Invite Vendor Admin, backfill).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { linksAdminRoutes } from './links.routes.js';
import { LinksService } from './links.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    linksService: LinksService;
  }
}

export const linksModule = defineModule({
  name: 'vendor-links',
  prefix: '/admin/vendors',
  register: (container) => {
    container.register({ linksService: asClass(LinksService).singleton() });
  },
  routes: linksAdminRoutes,
});
