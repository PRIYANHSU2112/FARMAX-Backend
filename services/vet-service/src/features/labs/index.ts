// Public API of the labs feature. Other features import ONLY from here.
export { LABS_AREA, LabBookingSchema, MyTestsSchema } from './labs.docs.js';
export { labsAdminModule, labsDoctorModule, labsModule } from './labs.module.js';
export type { LabsService } from './labs.service.js';
export {
  LAB_BOOKING_STATUSES,
  LAB_BOOKING_TRANSITIONS,
  LAB_REQUESTED_BY,
  LAB_RESULT_STATUSES,
  LAB_RESULT_TEMPLATES,
  SAMPLE_TYPES,
} from './labs.types.js';
