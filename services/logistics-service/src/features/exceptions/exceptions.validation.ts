import Joi from 'joi';

import { ID, PAGE, REASON, VERSION } from '../../middleware/http.js';

export const exceptionsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('OPEN', 'ACKNOWLEDGED', 'RESOLVED'),
    type: Joi.string().max(30),
    severity: Joi.string().valid('LOW', 'MEDIUM', 'HIGH', 'CRITICAL'),
    tripId: ID,
    ...PAGE,
    cursor: ID,
  }),
};
export const exceptionParams = { params: Joi.object({ id: ID.required() }) };
export const ackBody = {
  ...exceptionParams,
  body: Joi.object({ expectedVersion: VERSION.required() }),
};
export const resolveBody = {
  ...exceptionParams,
  body: Joi.object({ resolution: REASON.required(), expectedVersion: VERSION.required() }),
};
