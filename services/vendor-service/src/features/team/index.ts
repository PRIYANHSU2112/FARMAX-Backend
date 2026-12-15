// Public API of the team feature (D-79 P4 #112–116: the vendor's own portal users, through auth).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { teamRoutes } from './team.routes.js';
import { TeamService } from './team.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    teamService: TeamService;
  }
}

export const teamModule = defineModule({
  name: 'vendor-team',
  prefix: '/vendor',
  register: (container) => {
    container.register({ teamService: asClass(TeamService).singleton() });
  },
  routes: teamRoutes,
});

export { accessMatrix } from './team.service.js';
