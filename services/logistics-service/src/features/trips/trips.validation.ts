import Joi from 'joi';

import { ID, REASON } from '../../middleware/http.js';

const LAT = Joi.number().min(-90).max(90);
const LNG = Joi.number().min(-180).max(180);

export const tripIdParams = { params: Joi.object({ tripId: ID.required() }) };
export const declineBody = { ...tripIdParams, body: Joi.object({ reason: REASON.required() }) };
export const depotBody = {
  ...tripIdParams,
  body: Joi.object({ lat: LAT.required(), lng: LNG.required() }),
};
/** Optional current position for estimates (else the trip's last GPS point). */
export const positionQuery = {
  querystring: Joi.object({ lat: LAT, lng: LNG }).and('lat', 'lng'),
};
export const navigationQuery = {
  params: Joi.object({ shipmentId: ID.required() }),
  ...positionQuery,
};
