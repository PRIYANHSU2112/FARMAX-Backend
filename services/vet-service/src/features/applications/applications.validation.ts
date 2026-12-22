import Joi from 'joi';

import { CONSULT_MODES } from '../../adapters/modes.js';
import { CODE, DATE, ID, PAGE, REASON, RECEIPT, idParams } from '../../middleware/http.js';
import {
  APPLICATION_LIMITS as L,
  APPLICATION_SOURCES,
  APPLICATION_STATUSES,
  INVITE_STATUSES,
} from './applications.types.js';

const TEXT = (max: number) => Joi.string().trim().max(max).allow(null);
/** E.164, same rule as auth-service. */
const PHONE = Joi.string()
  .trim()
  .pattern(/^\+[1-9]\d{7,14}$/)
  .messages({ 'string.pattern.base': '{{#label}} must be E.164, e.g. +919876543210' });

export const draftSchema = {
  body: Joi.object({
    name: Joi.string().trim().min(2).max(80),
    email: Joi.string().trim().email({ tlds: false }).max(254).allow(null),
    degrees: Joi.array().items(Joi.string().trim().min(1).max(20)).max(L.degrees).unique(),
    title: TEXT(80),
    about: TEXT(1000),
    specialities: Joi.array().items(CODE).max(L.specialities).unique(),
    languages: Joi.array().items(CODE).max(L.languages).unique(),
    modes: Joi.array()
      .items(Joi.string().valid(...CONSULT_MODES))
      .unique(),
    practiceSince: Joi.number().integer().min(1950).max(2100).allow(null),
    clinicName: TEXT(120),
    clinicAddress: TEXT(300),
    serviceAreaNote: TEXT(300),
    photoUrl: Joi.string()
      .uri({ scheme: ['https'] })
      .max(500)
      .allow(null),
    registrationNo: Joi.string().trim().min(2).max(40).allow(null),
    council: Joi.string().trim().min(2).max(80).allow(null),
    registrationValidTill: DATE.allow(null),
    currentStep: Joi.number().integer().min(1).max(20),
  }).min(1),
};

export const submitSchema = {
  body: Joi.object({
    declarationsVersion: Joi.string()
      .pattern(/^[A-Za-z0-9._-]{1,20}$/)
      .required(),
  }),
};

export const documentSchema = {
  body: Joi.object({
    type: Joi.string().valid('CERTIFICATE', 'EDUCATION').required(),
    title: Joi.string().trim().min(1).max(120).required(),
    receipt: RECEIPT.required(),
  }),
};

export const documentIdSchema = { params: Joi.object({ documentId: ID.required() }) };

export const inviteIdSchema = idParams;

export const listApplicationsSchema = {
  querystring: Joi.object({
    status: Joi.string().valid(...APPLICATION_STATUSES.filter((s) => s !== 'DRAFT')),
    source: Joi.string().valid(...APPLICATION_SOURCES),
    ...PAGE,
  }),
};

export const applicationIdSchema = idParams;

export const approveSchema = {
  ...idParams,
  body: Joi.object({
    kind: Joi.string().valid('FARMX', 'FREELANCE').required(),
    nodeId: Joi.when('kind', { is: 'FARMX', then: ID.required(), otherwise: Joi.valid(null) }),
    serviceTypes: Joi.array()
      .items(Joi.string().valid('PANEL', 'FIELD'))
      .min(1)
      .unique()
      .required(),
    fee: Joi.number().min(0).max(100_000).precision(2),
    territoryCodes: Joi.array()
      .items(Joi.string().pattern(/^[A-Z]{2,3}$/))
      .max(20)
      .unique(),
    userId: ID,
    invitePhone: PHONE,
  }).oxor('userId', 'invitePhone'),
};

export const requestChangesSchema = {
  ...idParams,
  body: Joi.object({ note: Joi.string().trim().min(5).max(1000).required() }),
};

export const rejectSchema = { ...idParams, body: Joi.object({ reason: REASON.required() }) };

export const inviteSchema = {
  body: Joi.object({ vetId: ID.required(), phone: PHONE.required() }),
};

export const listInvitesSchema = {
  querystring: Joi.object({
    vetId: ID,
    status: Joi.string().valid(...INVITE_STATUSES),
    ...PAGE,
  }),
};

export const revokeInviteSchema = { ...idParams, body: Joi.object({ reason: REASON.required() }) };
