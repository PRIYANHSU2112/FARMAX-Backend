import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { TeamRepository } from './team.repository.js';
import { teamRoutes } from './team.routes.js';
import { TeamService } from './team.service.js';
import { teamWorkRoutes } from './team.work.routes.js';
import { TeamWorkService } from './team.work.js';

declare module '@fastify/awilix' {
  interface Cradle {
    teamRepository: TeamRepository;
    teamService: TeamService;
    teamWorkService: TeamWorkService;
  }
}

/** Warehouse team (W2.06, D-56): invite-only staff via auth-service + warehouse facts. */
export const teamModule = defineModule({
  name: 'team',
  prefix: '/admin/warehouses',
  register: (container) => {
    container.register({
      teamRepository: asClass(TeamRepository).singleton(),
      teamService: asClass(TeamService).singleton(),
      teamWorkService: asClass(TeamWorkService).singleton(),
    });
  },
  routes: teamRoutes,
});

/** D-78 N01 / N02 / D12 team summary + one task list + free-form tasks (panel `/wms`). */
export const teamWorkModule = defineModule({ name: 'team-work', prefix: '/wms', routes: teamWorkRoutes('panel') });

/** Same handlers for the admin panel (`/admin/wms`). */
export const teamWorkAdminModule = defineModule({
  name: 'team-work-admin',
  prefix: '/admin/wms',
  routes: teamWorkRoutes('admin'),
});
