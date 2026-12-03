import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { SettingsRepository } from './settings.repository.js';
import { settingsRoutes } from './settings.routes.js';
import { SettingsService } from './settings.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    settingsRepository: SettingsRepository;
    settingsService: SettingsService;
  }
}

/** Driver-app business settings: admin panel `/admin/logistics/settings` (GLOBAL). */
export const settingsModule = defineModule({
  name: 'settings',
  prefix: '/admin/logistics',
  register: (container) => {
    container.register({
      settingsRepository: asClass(SettingsRepository).singleton(),
      settingsService: asClass(SettingsService).singleton(),
    });
  },
  routes: settingsRoutes,
});
