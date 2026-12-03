// Public API of the custody feature. Other features import ONLY from here.
export { CUSTODY_AREA, DROP_AREA } from './custody.docs.js';
export { custodyAdminModule, custodyModule, driverCustodyModule } from './custody.module.js';
export type { CustodyService } from './custody.service.js';
