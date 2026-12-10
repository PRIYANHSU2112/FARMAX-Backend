import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { DashboardAlerts } from './dashboard.alerts.js';
import { DashboardRepository } from './dashboard.repository.js';
import { dashboardRoutes } from './dashboard.routes.js';
import { DashboardService } from './dashboard.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    dashboardRepository: DashboardRepository;
    dashboardService: DashboardService;
    dashboardAlerts: DashboardAlerts;
  }
}

/** D-74 W1 dashboards + alerts (panel `/wms`). */
export const dashboardModule = defineModule({
  name: 'dashboard',
  prefix: '/wms',
  register: (container) => {
    container.register({
      dashboardRepository: asClass(DashboardRepository).singleton(),
      dashboardService: asClass(DashboardService).singleton(),
      dashboardAlerts: asClass(DashboardAlerts).singleton(),
    });
  },
  routes: dashboardRoutes('panel'),
});

/** Same handlers for the admin panel (`/admin/wms`). */
export const dashboardAdminModule = defineModule({
  name: 'dashboard-admin',
  prefix: '/admin/wms',
  routes: dashboardRoutes('admin'),
});
