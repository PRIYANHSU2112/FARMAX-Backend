// Public API of the reviews feature. Other features import ONLY from here.
export { REVIEWS_AREA, ReviewSchema } from './reviews.docs.js';
export { reviewsAdminModule, reviewsDoctorModule, reviewsModule } from './reviews.module.js';
export type { ReviewsService } from './reviews.service.js';
