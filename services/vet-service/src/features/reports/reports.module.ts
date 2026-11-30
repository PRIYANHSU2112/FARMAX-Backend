import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { reportsAdminRoutes, reportsDoctorRoutes } from './reports.routes.js';
import { ReportsService } from './reports.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    reportsService: ReportsService;
  }
}

/** Admin `/admin/vet/reports`: vet performance, fee statement, antimicrobial use. */
export const reportsAdminModule = defineModule({
  name: 'reports-admin',
  prefix: '/admin/vet',
  register: (container) => {
    container.register({ reportsService: asClass(ReportsService).singleton() });
  },
  routes: reportsAdminRoutes,
});

/** Doctor `/vet/doctor`: my stats. */
export const reportsDoctorModule = defineModule({
  name: 'reports-doctor',
  prefix: '/vet/doctor',
  routes: reportsDoctorRoutes,
});
