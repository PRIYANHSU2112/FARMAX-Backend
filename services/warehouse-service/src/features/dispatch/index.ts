// Public API of the dispatch feature. Other features import ONLY from here.
export { dispatchAdminModule, dispatchInternalModule, dispatchModule } from './dispatch.module.js';
export { BULK_AREA, DISPATCH_AREA, FLEET_AREA, WIZARD_AREA } from './dispatch.docs.js';
export type { DispatchService } from './dispatch.service.js';
