import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_FARMER, AUTH_STAFF_GLOBAL, adminTag, farmerTag } from '../../docs/shared.js';

export const APPLICATIONS_AREA = 'Vet applications';
const tag = adminTag(APPLICATIONS_AREA);
const ftag = farmerTag(APPLICATIONS_AREA);

export const ApplicationViewSchema = Joi.object({
  id: Joi.string().required(),
  status: Joi.string().valid('SUBMITTED', 'APPROVED', 'REJECTED').required(),
  name: Joi.string().required(),
  phone: Joi.string().required().description('Masked: last 4 digits'),
  email: Joi.string().allow(null).required(),
  degrees: Joi.array().items(Joi.string()).required(),
  title: Joi.string().allow(null).required(),
  about: Joi.string().allow(null).required(),
  specialities: Joi.array().items(Joi.string()).required(),
  languages: Joi.array().items(Joi.string()).required(),
  territoryCodes: Joi.array().items(Joi.string()).required(),
  modes: Joi.array().items(Joi.string()).required(),
  practiceSince: Joi.number().allow(null).required(),
  clinic: Joi.object({
    name: Joi.string().allow(null),
    address: Joi.string().allow(null),
  }).required(),
  registration: Joi.object({
    no: Joi.string(),
    council: Joi.string(),
    validTill: Joi.string(),
  }).required(),
  documents: Joi.array()
    .items(
      Joi.object({
        type: Joi.string(),
        title: Joi.string(),
        mime: Joi.string(),
        url: Joi.string().allow(null).description('5-minute signed URL (admin detail only)'),
      }),
    )
    .required(),
  decidedAt: Joi.string().isoDate().allow(null).required(),
  rejectReason: Joi.string().allow(null).required(),
  vetId: Joi.string().allow(null).required(),
  createdAt: Joi.string().isoDate().required(),
}).meta({ className: 'VetApplication' });

const APPLICATION = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9401',
  status: 'SUBMITTED',
  name: 'Dr. Lavanya',
  phone: '******4321',
  email: 'lavanya@example.com',
  degrees: ['BVSc'],
  title: 'Poultry Vet',
  about: 'Broiler health and biosecurity.',
  specialities: ['BROILER_HEALTH', 'BIOSECURITY'],
  languages: ['EN', 'HI'],
  territoryCodes: ['WG'],
  modes: ['VOICE', 'CHAT'],
  practiceSince: 2019,
  clinic: { name: null, address: null },
  registration: { no: '5120', council: 'APSVC', validTill: '2029-06-30' },
  documents: [
    { type: 'CERTIFICATE', title: 'APSVC registration', mime: 'application/pdf', url: null },
  ],
  decidedAt: null,
  rejectReason: null,
  vetId: null,
  createdAt: '2026-11-28T06:00:00.000Z',
};

export const applicationsDocs = {
  apply: {
    tag: ftag,
    summary: 'Apply as a freelance vet',
    description:
      'Signed in with a VERIFIED phone (taken from the account; 409 `PHONE_NOT_VERIFIED` otherwise). Upload files first: `POST /v1/upload?purpose=vet_document`, then send the receipts. At least one CERTIFICATE (the council registration). One application under review per account and per phone (409 `APPLICATION_PENDING`). 5 per hour.',
    auth: AUTH_FARMER,
    rateLimit: '5 per user per hour',
    errors: [409, 422],
    requestExample: {
      name: 'Dr. Lavanya',
      email: 'lavanya@example.com',
      degrees: ['BVSc'],
      specialities: ['BROILER_HEALTH', 'BIOSECURITY'],
      languages: ['EN', 'HI'],
      territoryCodes: ['WG'],
      modes: ['VOICE', 'CHAT'],
      practiceSince: 2019,
      registrationNo: '5120',
      council: 'APSVC',
      registrationValidTill: '2029-06-30',
      documents: [{ type: 'CERTIFICATE', title: 'APSVC registration', receipt: 'eyJ….c2ln' }],
    },
    errorExamples: {
      409: {
        message: 'You already have an application under review',
        details: { reason: 'APPLICATION_PENDING' },
      },
    },
    success: {
      status: 201,
      description: 'Submitted',
      data: ApplicationViewSchema,
      example: { success: true, data: APPLICATION },
    },
  },
  mine: {
    tag: ftag,
    summary: 'My vet applications',
    auth: AUTH_FARMER,
    success: {
      status: 200,
      description: 'Applications (newest first)',
      data: Joi.array().items(ApplicationViewSchema),
      example: { success: true, data: [APPLICATION] },
    },
  },
  list: {
    tag,
    summary: 'Vet applications',
    description: 'Newest first; filter by status. Phones are masked.',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.view',
    success: {
      status: 200,
      description: 'Applications',
      data: ApplicationViewSchema,
      paginated: true,
      example: { success: true, data: [APPLICATION], meta: { nextCursor: null, limit: 20 } },
    },
  },
  get: {
    tag,
    summary: 'One application (with signed file URLs)',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.view',
    errors: [404],
    success: {
      status: 200,
      description: 'Application',
      data: ApplicationViewSchema,
      example: { success: true, data: APPLICATION },
    },
  },
  approve: {
    tag,
    summary: 'Approve: create the vet profile',
    description:
      'Maker ≠ checker: you cannot approve your own application or link your own account (409 `MAKER_CHECKER`). `userId` must be an INTERNAL staff account (the doctor panel login). Creates the vet (registration verified by you, files copied as private documents) in one transaction; a parallel decision answers 409 `ALREADY_DECIDED`.',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.manage',
    errors: [404, 409, 422],
    requestExample: {
      userId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9402',
      kind: 'FREELANCE',
      serviceTypes: ['PANEL'],
      fee: 299,
    },
    success: {
      status: 200,
      description: 'Approved',
      data: ApplicationViewSchema,
      example: {
        success: true,
        data: { ...APPLICATION, status: 'APPROVED', vetId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9403' },
      },
    },
  },
  reject: {
    tag,
    summary: 'Reject an application',
    description: 'Reason required; audited. Terminal.',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.manage',
    errors: [404, 409, 422],
    requestExample: { reason: 'Registration number not found in the council register' },
    success: {
      status: 200,
      description: 'Rejected',
      data: ApplicationViewSchema,
      example: { success: true, data: { ...APPLICATION, status: 'REJECTED' } },
    },
  },
} satisfies Record<string, RouteDocs>;
