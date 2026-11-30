import Joi from 'joi';

import { CONSULT_MODES } from '../../adapters/modes.js';
import { CODE, DATE, ID, PAGE, REASON, RECEIPT, idParams } from '../../middleware/http.js';
import { APPLICATION_STATUSES } from './applications.types.js';

const TEXT = (max: number) => Joi.string().trim().max(max).allow(null);

export const applySchema = {
  body: Joi.object({
    name: Joi.string().trim().min(2).max(80).required(),
    email: Joi.string().trim().email({ tlds: false }).max(254).allow(null),
    degrees: Joi.array()
      .items(Joi.string().trim().min(1).max(20))
      .min(1)
      .max(8)
      .unique()
      .required(),
    title: TEXT(80),
    about: TEXT(1000),
    specialities: Joi.array().items(CODE).min(1).max(12).unique().required(),
    languages: Joi.array().items(CODE).min(1).max(10).unique().required(),
    territoryCodes: Joi.array()
      .items(Joi.string().pattern(/^[A-Z]{2,3}$/))
      .max(20)
      .unique(),
    modes: Joi.array()
      .items(Joi.string().valid(...CONSULT_MODES))
      .min(1)
      .unique()
      .required(),
    practiceSince: Joi.number().integer().min(1950).max(2100).allow(null),
    clinicName: TEXT(120),
    clinicAddress: TEXT(300),
    registrationNo: Joi.string().trim().min(2).max(40).required(),
    council: Joi.string().trim().min(2).max(80).required(),
    registrationValidTill: DATE.required(),
    documents: Joi.array()
      .items(
        Joi.object({
          type: Joi.string().valid('CERTIFICATE', 'EDUCATION').required(),
          title: Joi.string().trim().min(1).max(120).required(),
          receipt: RECEIPT.required(),
        }),
      )
      .min(1)
      .max(10)
      .required(),
  }),
};

export const listApplicationsSchema = {
  querystring: Joi.object({ status: Joi.string().valid(...APPLICATION_STATUSES), ...PAGE }),
};

export const applicationIdSchema = idParams;

export const approveSchema = {
  ...idParams,
  body: Joi.object({
    userId: ID.required(),
    kind: Joi.string().valid('WAREHOUSE', 'FREELANCE').required(),
    nodeId: Joi.when('kind', { is: 'WAREHOUSE', then: ID.required(), otherwise: Joi.valid(null) }),
    serviceTypes: Joi.array()
      .items(Joi.string().valid('PANEL', 'FIELD'))
      .min(1)
      .unique()
      .required(),
    fee: Joi.number().min(0).max(100_000).precision(2),
  }),
};

export const rejectSchema = { ...idParams, body: Joi.object({ reason: REASON.required() }) };
