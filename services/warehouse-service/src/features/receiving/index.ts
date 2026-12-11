// Public API of the receiving feature (D-74 W6). Other features import ONLY from here.
export { receivingAdminModule, receivingModule } from './receiving.module.js';
export { CLAIMS_AREA, RECEIVING_AREA } from './receiving.docs.js';
export type { FromGateInput, ReceivingService } from './receiving.service.js';
export type { DnInput, ReceivingClaims } from './receiving.claims.js';
export { RESOLUTIONS, toPaise } from './receiving.rules.js';
