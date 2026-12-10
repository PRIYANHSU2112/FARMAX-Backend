import { statsQuery } from '@farmx/common/stats';
import Joi from 'joi';

import { ID, PAGE } from '../../middleware/http.js';

const REASON = Joi.string().trim().min(3).max(300).required();

export const listSchema = { querystring: Joi.object(PAGE) };

export const claimSchema = {
  body: Joi.object({ code: Joi.string().trim().min(5).max(24).required() }),
};

/** Optional claim-time range (`to` exclusive): keyset paging on (createdAt, id) needs no range. */
export const adminListSchema = {
  querystring: Joi.object({
    from: Joi.date().iso().raw(),
    to: Joi.date()
      .iso()
      .raw()
      .when('from', { is: Joi.exist(), then: Joi.date().greater(Joi.ref('from')) }),
    status: Joi.string().valid(
      'ATTACHED',
      'ON_HOLD',
      'REWARDED',
      'REVERSED',
      'EXPIRED',
      'REJECTED',
      'CANCELLED',
    ),
    referrerUserId: ID,
    ...PAGE,
  }),
};

/** Stats over a growing table: India days, both required, at most 92 apart (house rule). */
export const adminStatsSchema = { querystring: statsQuery() };

export const referralIdSchema = { params: Joi.object({ id: ID.required() }) };

export const decideSchema = {
  params: Joi.object({ id: ID.required() }),
  body: Joi.object({ reason: REASON }),
};

export const disableCodeSchema = {
  params: Joi.object({ code: Joi.string().trim().min(5).max(24).required() }),
  body: Joi.object({ reason: REASON }),
};
