// Public API of the prescriptions feature. Other features import ONLY from here.
export {
  MedicalRecordSchema,
  PRESCRIPTIONS_AREA,
  RxCardSchema,
  RxDetailSchema,
} from './prescriptions.docs.js';
export {
  prescriptionsAdminModule,
  prescriptionsDoctorModule,
  prescriptionsModule,
} from './prescriptions.module.js';
export { prescriptionsInternalModule } from './prescriptions.search.js';
export type { PrescriptionsService } from './prescriptions.service.js';
export {
  DOSE_UNITS,
  OUTSIDE_RX_STATUSES,
  OUTSIDE_RX_TRANSITIONS,
  RX_FREQUENCIES,
  RX_ROUTES,
  RX_SOURCES,
  RX_STATUSES,
  RX_TRANSITIONS,
  RX_WARNING_STATUSES,
  RX_WARNING_TYPES,
  SHARE_TOKEN_KINDS,
} from './prescriptions.types.js';
