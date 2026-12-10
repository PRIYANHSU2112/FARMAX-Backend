import { ID } from '../../middleware/http.js';
import { AUDIENCE } from '../bookings/index.js';

/** The same filters a booking stores, plus the step-1 product (for the B2C lock). */
export const estimateSchema = {
  body: AUDIENCE.keys({
    productId: ID.description('Step 1 product: the answer says if B2C buyers may see it'),
    variantId: ID,
  }),
};
