import { defineModule } from '@farmx/common/server';

import { consignmentRoutes } from './consignment.routes.js';

/** Vendor stock by vendor, batch, bin and challan date (FR-FIN-09); warehouse-service owns it. */
export const consignmentModule = defineModule({
  name: 'consignment',
  prefix: '/admin/accounting',
  routes: consignmentRoutes,
});
