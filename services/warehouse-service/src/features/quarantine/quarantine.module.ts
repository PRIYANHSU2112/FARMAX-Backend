import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { QuarantineRepository } from './quarantine.repository.js';
import { quarantineRoutes } from './quarantine.routes.js';
import { VendorReturns } from './quarantine.rtv.js';
import { QuarantineService } from './quarantine.service.js';
import { QuarantineWriteOffs } from './quarantine.writeoffs.js';

declare module '@fastify/awilix' {
  interface Cradle {
    quarantineRepository: QuarantineRepository;
    quarantineService: QuarantineService;
    quarantineWriteOffs: QuarantineWriteOffs;
    vendorReturns: VendorReturns;
  }
}

/** D-77 W14 quality holds, investigations, expiry, write-offs, returns to vendor: `/wms/quarantine/*`. */
export const quarantineModule = defineModule({
  name: 'quarantine',
  prefix: '/wms',
  register: (container) => {
    container.register({
      quarantineRepository: asClass(QuarantineRepository).singleton(),
      quarantineService: asClass(QuarantineService).singleton(),
      quarantineWriteOffs: asClass(QuarantineWriteOffs).singleton(),
      vendorReturns: asClass(VendorReturns).singleton(),
    });
  },
  routes: quarantineRoutes('panel'),
});

/** Same handlers for the admin panel (`/admin/wms/quarantine/*`) + QA / Finance / RTV approvals. */
export const quarantineAdminModule = defineModule({
  name: 'quarantine-admin',
  prefix: '/admin/wms',
  routes: quarantineRoutes('admin'),
});
