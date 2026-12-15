// Public API of the promotions feature. Other features import ONLY from here.
export { promotionsInternalModule, promotionsModule } from './promotions.module.js';
export type { PromotionsService } from './promotions.service.js';
export type { PromotionView } from './promotions.types.js';
export { ADMIN_PROMOTIONS_TAG } from './promotions.docs.js';
