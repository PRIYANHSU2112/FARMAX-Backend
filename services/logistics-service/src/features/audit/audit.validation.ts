import Joi from 'joi';

import { ID, PAGE } from '../../middleware/http.js';

export const auditQuery = {
  querystring: Joi.object({
    targetType: Joi.string().valid(
      'driver',
      'vehicle',
      'document',
      'setting',
      'projection',
      'checklist',
      'shift',
      'trip',
      'exception',
      'custody',
      'rate_card',
      'statement',
      'bank_account',
    ),
    targetId: Joi.string().max(60),
    actorUserId: ID,
    ...PAGE,
    cursor: ID,
  }),
};
