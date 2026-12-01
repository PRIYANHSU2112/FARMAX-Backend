// Public API of the clinical feature. Other features import ONLY from here.
export { clinicalAdminModule, clinicalDoctorModule, clinicalModule } from './clinical.module.js';
export { CLINICAL_AREA, SummarySchema } from './clinical.docs.js';
export { FOLLOW_UP } from './clinical.validation.js';
export type { ClinicalService } from './clinical.service.js';
export {
  FOLLOW_UP_STATUSES,
  FOLLOW_UP_TRANSITIONS,
  FOLLOW_UP_TYPES,
  type FollowUpInput,
} from './clinical.types.js';
