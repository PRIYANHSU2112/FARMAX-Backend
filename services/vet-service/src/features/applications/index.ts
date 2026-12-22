// Public API of the applications feature. Other features import ONLY from here.
export { APPLICATIONS_AREA, ONBOARDING_AREA } from './applications.docs.js';
export { applicationsAdminModule, applicationsModule } from './applications.module.js';
export type { ApplicationsService } from './applications.service.js';
export { APPLICATION_TRANSITIONS, INVITE_TRANSITIONS } from './applications.transitions.js';
