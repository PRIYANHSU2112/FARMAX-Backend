import Joi from 'joi';

import { REASON, VERSION } from '../../middleware/http.js';
import { SETTING_KEYS } from './settings.rules.js';

export const settingParams = {
  params: Joi.object({
    key: Joi.string()
      .valid(...SETTING_KEYS)
      .required(),
  }),
};

/** The value is checked against the key's own schema in the service (422 `value.<path>`). */
export const settingPatch = {
  ...settingParams,
  body: Joi.object({
    value: Joi.object().required(),
    expectedVersion: VERSION.required(),
    reason: REASON.required(),
  }),
};
