import Joi from 'joi';

import { ID, PAGE } from '../../middleware/http.js';

export const pageSchema = { querystring: Joi.object(PAGE) };

export const advertiserLedgerSchema = {
  params: Joi.object({ advertiserId: ID.required() }),
  querystring: Joi.object(PAGE),
};
