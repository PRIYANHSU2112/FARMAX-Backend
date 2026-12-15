import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { LabelsPrint } from './labels.print.js';
import { LabelsReprints } from './labels.reprints.js';
import { LabelsRepository } from './labels.repository.js';
import { labelsRoutes } from './labels.routes.js';
import { LabelsService } from './labels.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    labelsRepository: LabelsRepository;
    labelsService: LabelsService;
    labelsPrint: LabelsPrint;
    labelsReprints: LabelsReprints;
  }
}

/** D-74 W7 QR labels: panel `/wms/labels*`. */
export const labelsModule = defineModule({
  name: 'labels',
  prefix: '/wms',
  register: (container) => {
    container.register({
      labelsRepository: asClass(LabelsRepository).singleton(),
      labelsService: asClass(LabelsService).singleton(),
      labelsPrint: asClass(LabelsPrint).singleton(),
      labelsReprints: asClass(LabelsReprints).singleton(),
    });
  },
  routes: labelsRoutes('panel'),
});

/** Same handlers for the admin panel (`/admin/wms/labels*`). */
export const labelsAdminModule = defineModule({
  name: 'labels-admin',
  prefix: '/admin/wms',
  routes: labelsRoutes('admin'),
});
