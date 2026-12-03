import Joi from 'joi';

import { RECEIPT } from '../../middleware/http.js';

export const returnScanBody = {
  body: Joi.object({ code: Joi.string().trim().min(3).max(60).required() }),
};
export const endBody = {
  body: Joi.object({
    odometerKm: Joi.number().integer().min(0).max(9_999_999).required(),
    odometerPhotoReceipt: RECEIPT,
    coolantReturned: Joi.number().integer().min(0).max(500),
    lat: Joi.number().min(-90).max(90).required(),
    lng: Joi.number().min(-180).max(180).required(),
  }),
};
