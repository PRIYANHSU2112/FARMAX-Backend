// Public API of the consultations feature. Other features import ONLY from here.
export {
  CONSULTATIONS_AREA,
  ConfirmSchema,
  ConsultationSchema,
  HoldSchema,
  VetContextSchema,
} from './consultations.docs.js';
export type { ConsultationsLifecycle } from './consultations.lifecycle.js';
export {
  consultationsAdminModule,
  consultationsDoctorModule,
  consultationsModule,
} from './consultations.module.js';
export { START_EARLY_MINUTES, type ConsultationsService } from './consultations.service.js';
export { CONSULTATION_TRANSITIONS } from './consultations.transitions.js';
export {
  ATTACHMENT_KINDS,
  BOOKING_TYPES,
  CONSENT_TYPES,
  CONSULT_EVENT_TYPES,
  CONSULT_REFUND_STATUSES,
  CONSULTATION_STATUSES,
  VET_DOC_KINDS,
} from './consultations.types.js';
