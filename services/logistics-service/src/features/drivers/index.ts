// Public API of the drivers feature. Other features import ONLY from here.
export { DRIVERS_AREA, PROFILE_AREA } from './drivers.docs.js';
export { driverAppModule, driversAdminModule, driversModule } from './drivers.module.js';
export type { Eligibility } from './drivers.repository.js';
export type { DriversService, Subject, SubjectType } from './drivers.service.js';
