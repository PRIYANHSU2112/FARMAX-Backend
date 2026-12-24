// Public API of the quarantine feature. Other features import ONLY from here.
export { quarantineAdminModule, quarantineModule } from './quarantine.module.js';
export { QUARANTINE_AREA } from './quarantine.docs.js';
export type { HoldPosition } from './quarantine.service.js';
