import Joi from 'joi';

import { VERSION } from '../../middleware/http.js';
import { APPROVAL_SUBJECTS, APPROVER_PERMISSIONS, MAX_TIERS } from './approvals.rules.js';

const SUBJECT = Joi.string().valid(...APPROVAL_SUBJECTS);

export const listRulesSchema = { querystring: Joi.object({ subject: SUBJECT }) };

export const replaceRulesSchema = {
  params: Joi.object({ subject: SUBJECT.required() }),
  body: Joi.object({
    expectedVersion: VERSION.required(),
    tiers: Joi.array()
      .items(
        Joi.object({
          tier: Joi.number().integer().min(1).max(MAX_TIERS).required(),
          minUnits: Joi.number().integer().min(1).allow(null).default(null),
          minPct: Joi.number().greater(0).max(1000).precision(2).allow(null).default(null),
          minValue: Joi.number().greater(0).max(1e10).precision(2).allow(null).default(null),
          permission: Joi.string()
            .valid(...APPROVER_PERMISSIONS)
            .required(),
          label: Joi.string().trim().min(2).max(80).required(),
        }),
      )
      .min(1)
      .max(MAX_TIERS)
      .unique('tier')
      .required(),
  }),
};
