// Public API of the reservations feature.
export {
  reservationsInternalModule,
  reservationsMetricsModule,
  reservationsModule,
} from './reservations.module.js';
export type { ReservationsService } from './reservations.service.js';
export { ADMIN_INVENTORY_METRICS_TAG, ADMIN_RESERVATIONS_TAG } from './reservations.docs.js';
