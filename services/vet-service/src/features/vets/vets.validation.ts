import Joi from 'joi';

import { CONSULT_MODES } from '../../adapters/modes.js';
import { CODE, DATE, ID, PAGE, REASON, RECEIPT, idParams } from '../../middleware/http.js';
import { VET_DOCUMENT_TYPES, VET_KINDS, VET_SERVICE_TYPES, VET_STATUSES } from './vets.types.js';

const NULLABLE_TEXT = (max: number) => Joi.string().trim().max(max).allow(null);

const fields = {
  // COMPANY vets come from vendor memberships (D-81 P10), never from this form.
  kind: Joi.string().valid('FARMX', 'FREELANCE'),
  nodeId: ID.allow(null),
  userId: ID.allow(null),
  name: Joi.string().trim().min(2).max(80),
  photoUrl: Joi.string()
    .uri({ scheme: ['https', 'http'] })
    .max(500)
    .allow(null),
  degrees: Joi.array().items(Joi.string().trim().min(1).max(20)).min(1).max(8).unique(),
  title: NULLABLE_TEXT(80),
  about: NULLABLE_TEXT(1000),
  specialities: Joi.array().items(CODE).max(12).unique(),
  languages: Joi.array().items(CODE).min(1).max(10).unique(),
  territoryCodes: Joi.array()
    .items(Joi.string().pattern(/^[A-Z]{2,3}$/))
    .max(20)
    .unique(),
  serviceTypes: Joi.array()
    .items(Joi.string().valid(...VET_SERVICE_TYPES))
    .min(1)
    .unique(),
  modes: Joi.array()
    .items(Joi.string().valid(...CONSULT_MODES))
    .min(1)
    .unique(),
  clinicName: NULLABLE_TEXT(120),
  clinicAddress: NULLABLE_TEXT(300),
  practiceSince: Joi.number().integer().min(1950).max(2100).allow(null),
  registrationNo: Joi.string().trim().min(2).max(40),
  council: Joi.string().trim().min(2).max(80),
  registrationValidTill: DATE,
  fee: Joi.number().min(0).max(100_000).precision(2),
};

export const listVetsSchema = {
  querystring: Joi.object({
    status: Joi.string().valid(...VET_STATUSES),
    kind: Joi.string().valid(...VET_KINDS),
    nodeId: ID,
    q: Joi.string().trim().min(1).max(80),
    ...PAGE,
  }),
};

export const createVetSchema = {
  body: Joi.object({
    ...fields,
    kind: fields.kind.required(),
    nodeId: Joi.when('kind', {
      is: 'FARMX',
      then: ID.required(),
      otherwise: Joi.valid(null),
    }),
    name: fields.name.required(),
    degrees: fields.degrees.required(),
    specialities: fields.specialities.required(),
    languages: fields.languages.required(),
    serviceTypes: fields.serviceTypes.required(),
    modes: fields.modes.required(),
    registrationNo: fields.registrationNo.required(),
    council: fields.council.required(),
    registrationValidTill: fields.registrationValidTill.required(),
  }),
};

export const updateVetSchema = { ...idParams, body: Joi.object(fields).min(1) };

export const vetIdSchema = idParams;

export const statusSchema = {
  ...idParams,
  body: Joi.object({
    to: Joi.string()
      .valid(...VET_STATUSES)
      .required(),
    reason: REASON.required(),
  }),
};

const docParams = { params: Joi.object({ id: ID.required(), docId: ID.required() }) };

export const addDocumentSchema = {
  ...idParams,
  body: Joi.object({
    type: Joi.string()
      .valid(...VET_DOCUMENT_TYPES)
      .required(),
    title: Joi.string().trim().min(1).max(120).required(),
    specialities: fields.specialities,
    receipt: RECEIPT,
    isPublic: Joi.boolean(),
    sortOrder: Joi.number().integer().min(0).max(999),
  }),
};

export const updateDocumentSchema = {
  ...docParams,
  body: Joi.object({
    title: Joi.string().trim().min(1).max(120),
    specialities: fields.specialities,
    isPublic: Joi.boolean(),
    sortOrder: Joi.number().integer().min(0).max(999),
  }).min(1),
};

export const deactivateDocumentSchema = {
  ...docParams,
  body: Joi.object({ reason: REASON.required() }),
};

export const doctorUpdateSchema = {
  body: Joi.object({
    photoUrl: fields.photoUrl,
    about: fields.about,
    languages: fields.languages,
    clinicName: fields.clinicName,
    clinicAddress: fields.clinicAddress,
  }).min(1),
};

export const presenceSchema = { body: Joi.object({ online: Joi.boolean().required() }) };

/** D-81: pause / resume the linked account's doctor access. */
export const appAccessSchema = {
  ...idParams,
  body: Joi.object({
    action: Joi.string().valid('SUSPEND', 'RESTORE').required(),
    reason: REASON.required(),
  }),
};

export const rejectRenewalSchema = { ...idParams, body: Joi.object({ reason: REASON.required() }) };

/** D-81: the vet adds a certificate / degree file. */
export const myDocumentSchema = {
  body: Joi.object({
    type: Joi.string()
      .valid(...VET_DOCUMENT_TYPES)
      .required(),
    title: Joi.string().trim().min(1).max(120).required(),
    specialities: fields.specialities,
    receipt: RECEIPT.required(),
  }),
};

/** D-81: a renewed council registration. */
export const renewalSchema = {
  body: Joi.object({ validTill: DATE.required(), receipt: RECEIPT.required() }),
};
