import Joi from 'joi';

import { ID } from '../../middleware/http.js';
import { PRICED_CODES } from '../placements/index.js';

const CATEGORY_SCOPED = ['P2_CATEGORY_BANNER', 'P3_SPONSORED_PRODUCT'];

const serveQuery = {
  placement: Joi.string()
    .valid(...PRICED_CODES)
    .required(),
  categoryId: ID.when('placement', {
    is: Joi.valid(...CATEGORY_SCOPED),
    then: Joi.required(),
  }).description('The category on screen (required for P2 / P3)'),
  limit: Joi.number()
    .integer()
    .min(1)
    .max(10)
    .description('Default: the placement’s seats per day'),
};

export const serveSchema = { querystring: Joi.object(serveQuery) };
