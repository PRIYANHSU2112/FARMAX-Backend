import Joi from 'joi';

import { ID, PAGE, dayRange } from '../../middleware/http.js';

const PLACEMENT = Joi.string().valid(
  'P1_HOME_HERO',
  'P2_CATEGORY_BANNER',
  'P3_SPONSORED_PRODUCT',
  'P4_FEED_CARD',
  'P5_INTERSTITIAL',
  'P6_CLEARANCE',
  'P7_MESSAGING',
);

export const rangeSchema = { querystring: dayRange() };
export const resultsSchema = {
  querystring: dayRange({ advertiserId: ID, placementCode: PLACEMENT, ...PAGE }),
};
export const healthSchema = {
  querystring: dayRange({
    advertiserId: ID,
    placementCode: PLACEMENT,
    objective: Joi.string().valid(
      'BRAND_AWARENESS',
      'PRODUCT_PROMOTION',
      'CLEARANCE_PUSH',
      'SALES_CALL',
    ),
  }),
};
