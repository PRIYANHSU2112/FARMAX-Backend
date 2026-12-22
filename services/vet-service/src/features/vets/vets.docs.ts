import { countsSchema } from '@farmx/common/stats';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  AUTH_DOCTOR,
  AUTH_STAFF,
  IF_MATCH_HEADER,
  VERSION_CONFLICT,
  adminTag,
  doctorTag,
} from '../../docs/shared.js';

export const VETS_AREA = 'Vets';
export const DOCTOR_PROFILE_AREA = 'Profile & presence';
const tag = adminTag(VETS_AREA);
const dtag = doctorTag(DOCTOR_PROFILE_AREA);

const nullableString = Joi.string().allow(null);

/** Admin view: every field the farmer screens show + verification / status controls. */
export const VetAdminViewSchema = Joi.object({
  id: Joi.string().required(),
  userId: nullableString.required(),
  linkedUserType: Joi.string()
    .valid('VET', 'INTERNAL')
    .allow(null)
    .required()
    .description('VET = FarmX Vet app account · INTERNAL = web doctor panel · null = not linked'),
  kind: Joi.string()
    .valid('FARMX', 'FREELANCE', 'COMPANY')
    .required()
    .description(
      "FARMX = a FarmX warehouse vet (was WAREHOUSE) · COMPANY = a vendor's vet (D-81 P10)",
    ),
  nodeId: nullableString.required(),
  name: Joi.string().required(),
  photoUrl: nullableString.required(),
  degrees: Joi.array().items(Joi.string()).required(),
  title: nullableString.required(),
  about: nullableString.required(),
  specialities: Joi.array().items(Joi.string()).required(),
  languages: Joi.array().items(Joi.string()).required(),
  territoryCodes: Joi.array().items(Joi.string()).required(),
  serviceTypes: Joi.array().items(Joi.string()).required(),
  modes: Joi.array().items(Joi.string()).required(),
  clinic: Joi.object({ name: nullableString, address: nullableString }).required(),
  practiceSince: Joi.number().allow(null).required(),
  experienceYears: Joi.number().allow(null).required(),
  registration: Joi.object({
    no: Joi.string(),
    council: Joi.string(),
    validTill: Joi.string(),
    validToday: Joi.boolean(),
    verified: Joi.boolean(),
    verifiedAt: nullableString,
    verifiedBy: nullableString,
    updatedBy: Joi.string(),
  }).required(),
  fee: Joi.string().required().description('₹, fixed-scale decimal, e.g. "299.00"'),
  status: Joi.string().valid('ACTIVE', 'ON_LEAVE', 'BLOCKED', 'INACTIVE').required(),
  statusReason: nullableString.required(),
  onboardedVia: Joi.string().valid('ADMIN', 'SELF', 'INVITE').required(),
  accountHold: Joi.string()
    .valid('PENDING_DELETION', 'SUSPENDED', 'DEACTIVATED')
    .allow(null)
    .required()
    .description('The linked account is not ACTIVE in auth: hidden from farmers, cannot be booked'),
  appAccess: Joi.object({
    suspended: Joi.boolean().required(),
    suspendedAt: nullableString.required(),
  }).required(),
  renewal: Joi.object({
    validTill: Joi.string().required(),
    documentId: Joi.string().required(),
    requestedAt: Joi.string().isoDate().required(),
  })
    .allow(null)
    .required()
    .description('A registration renewal sent by the vet, waiting for staff'),
  rating: Joi.number().allow(null).required(),
  reviewCount: Joi.number().integer().required(),
  consultCount: Joi.number().integer().required(),
  version: Joi.number().integer().required(),
  createdAt: Joi.string().isoDate().required(),
  updatedAt: Joi.string().isoDate().required(),
}).meta({ className: 'VetAdmin' });

const DocumentViewSchema = Joi.object({
  id: Joi.string().required(),
  type: Joi.string().valid('CERTIFICATE', 'EDUCATION').required(),
  title: Joi.string().required(),
  specialities: Joi.array().items(Joi.string()).required(),
  hasFile: Joi.boolean().required(),
  mime: nullableString.required(),
  url: nullableString.required().description('5-minute signed URL (admin view), null otherwise'),
  isPublic: Joi.boolean().required(),
  sortOrder: Joi.number().integer().required(),
  version: Joi.number().integer().required(),
}).meta({ className: 'VetDocument' });

export const VET_EXAMPLE = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9201',
  userId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9202',
  linkedUserType: 'VET',
  kind: 'FARMX',
  nodeId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9203',
  name: 'Dr. K. Srinivas',
  photoUrl: 'https://cdn.farmx.in/vets/srinivas.webp',
  degrees: ['BVSc', 'MVSc'],
  title: 'Poultry Specialist',
  about:
    'Specializes in layer flock health, respiratory disease prevention, and post-mortem clinical diagnostics across Andhra Pradesh and Telangana.',
  specialities: ['LAYERS', 'RESPIRATORY', 'POST_MORTEM'],
  languages: ['EN', 'HI'],
  territoryCodes: ['WG', 'EG'],
  serviceTypes: ['PANEL'],
  modes: ['VOICE', 'CHAT'],
  clinic: { name: 'Care Avian Medical Center', address: 'Denduluru Bypass, West Godavari' },
  practiceSince: 2014,
  experienceYears: 12,
  registration: {
    no: '4471',
    council: 'APSVC',
    validTill: '2028-03-31',
    validToday: true,
    verified: true,
    verifiedAt: '2026-11-28T05:00:00.000Z',
    verifiedBy: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9204',
    updatedBy: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9205',
  },
  fee: '299.00',
  status: 'ACTIVE',
  statusReason: null,
  onboardedVia: 'SELF',
  accountHold: null,
  appAccess: { suspended: false, suspendedAt: null },
  renewal: null,
  rating: 4.8,
  reviewCount: 512,
  consultCount: 540,
  version: 3,
  createdAt: '2026-11-28T04:00:00.000Z',
  updatedAt: '2026-11-28T05:00:00.000Z',
};

const DOCUMENT = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9211',
  type: 'EDUCATION',
  title: 'MVSc',
  specialities: ['LAYERS', 'RESPIRATORY', 'POST_MORTEM'],
  hasFile: false,
  mime: null,
  url: null,
  isPublic: true,
  sortOrder: 1,
  version: 0,
};

const SCOPED =
  'A warehouse-scoped caller covers the FARMX vets of that warehouse only; anything else answers 404.';

export const vetsDocs = {
  stats: {
    tag,
    summary: 'Vet counts',
    description: `By status and kind, and how many registrations are not verified yet. ${SCOPED}`,
    auth: AUTH_STAFF,
    permission: 'vets.view',
    success: {
      status: 200,
      description: 'Counts',
      data: Joi.object({
        total: Joi.number().integer(),
        byStatus: countsSchema('Vets per status'),
        byKind: countsSchema('Vets per kind'),
        unverified: Joi.number().integer(),
      }),
    },
  },
  list: {
    tag,
    summary: 'Vets (admin)',
    description: `Newest first. Filters: status, kind, warehouse (\`nodeId\`), name / registration search. ${SCOPED}`,
    auth: AUTH_STAFF,
    permission: 'vets.view',
    success: {
      status: 200,
      description: 'Vets',
      data: VetAdminViewSchema,
      paginated: true,
      example: { success: true, data: [VET_EXAMPLE], meta: { nextCursor: null, limit: 20 } },
    },
  },
  create: {
    tag,
    summary: 'Add a vet profile',
    description:
      'FARMX vets need `nodeId` and `vets.manage` at that warehouse; FREELANCE vets need it GLOBALLY. Speciality / language codes must be active options. `userId` links an INTERNAL staff account (doctor panel); without it the vet is not listed to farmers. The registration starts UNVERIFIED: someone else must verify it. `fee` defaults to the `defaultFee` setting.',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [409, 422],
    requestExample: {
      kind: 'FARMX',
      nodeId: VET_EXAMPLE.nodeId,
      name: 'Dr. K. Srinivas',
      degrees: ['BVSc', 'MVSc'],
      title: 'Poultry Specialist',
      specialities: ['LAYERS', 'RESPIRATORY', 'POST_MORTEM'],
      languages: ['EN', 'HI'],
      territoryCodes: ['WG', 'EG'],
      serviceTypes: ['PANEL'],
      modes: ['VOICE', 'CHAT'],
      clinicName: 'Care Avian Medical Center',
      clinicAddress: 'Denduluru Bypass, West Godavari',
      practiceSince: 2014,
      registrationNo: '4471',
      council: 'APSVC',
      registrationValidTill: '2028-03-31',
      fee: 299,
    },
    errorExamples: {
      409: [
        {
          summary: 'Registration taken',
          message: 'Another vet already has this council registration number',
          details: { reason: 'REGISTRATION_TAKEN' },
        },
        {
          summary: 'Account already linked',
          message: 'This staff account is already linked to a vet',
          details: { reason: 'USER_ALREADY_VET' },
        },
      ],
    },
    success: {
      status: 201,
      description: 'Created',
      data: VetAdminViewSchema,
      example: { success: true, data: { ...VET_EXAMPLE, version: 0 } },
    },
  },
  get: {
    tag,
    summary: 'One vet (admin), with all documents',
    description: `Certificates come with 5-minute signed URLs. ${SCOPED}`,
    auth: AUTH_STAFF,
    permission: 'vets.view',
    errors: [404],
    success: {
      status: 200,
      description: 'Vet',
      data: VetAdminViewSchema.keys({ documents: Joi.array().items(DocumentViewSchema) }),
      example: { success: true, data: { ...VET_EXAMPLE, documents: [DOCUMENT] } },
    },
  },
  update: {
    tag,
    summary: 'Edit a vet profile',
    description:
      'Send the `version` you read as If-Match. Changing the registration number, council or validity clears the verification (it must be verified again by someone else). Moving a vet to another warehouse needs `vets.manage` at both.',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    headers: IF_MATCH_HEADER,
    errors: [400, 404, 409, 422],
    requestExample: { fee: 349, about: 'Layer health and respiratory disease specialist.' },
    errorExamples: { 409: VERSION_CONFLICT },
    success: {
      status: 200,
      description: 'Updated',
      data: VetAdminViewSchema,
      example: { success: true, data: { ...VET_EXAMPLE, fee: '349.00', version: 4 } },
    },
  },
  status: {
    tag,
    summary: 'Leave, block, deactivate or reactivate a vet',
    description:
      'ACTIVE ⇄ ON_LEAVE; ACTIVE / ON_LEAVE → BLOCKED; → INACTIVE; back to ACTIVE only with a registration valid today (409 `REGISTRATION_NOT_VALID`). Reason required; audited. Leaving ACTIVE takes the vet offline.',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409, 422],
    requestExample: { to: 'ON_LEAVE', reason: 'Annual leave 1–10 Dec' },
    errorExamples: {
      409: {
        message: 'A INACTIVE vet cannot become ON_LEAVE',
        details: { reason: 'INVALID_TRANSITION' },
      },
    },
    success: {
      status: 200,
      description: 'Changed',
      data: VetAdminViewSchema,
      example: {
        success: true,
        data: { ...VET_EXAMPLE, status: 'ON_LEAVE', statusReason: 'Annual leave 1–10 Dec' },
      },
    },
  },
  verify: {
    tag,
    summary: 'Verify the council registration (checker)',
    description:
      'Maker ≠ checker: the person who entered or last changed the registration, and the vet themself, cannot verify it (409 `MAKER_CHECKER`). The registration must be valid today. Only a verified, valid registration is listed to farmers ("Verified to 2028").',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409],
    errorExamples: {
      409: {
        message:
          'Someone other than the person who entered the registration (and not the vet) must verify it',
        details: { reason: 'MAKER_CHECKER' },
      },
    },
    success: {
      status: 200,
      description: 'Verified',
      data: VetAdminViewSchema,
      example: { success: true, data: VET_EXAMPLE },
    },
  },
  addDocument: {
    tag,
    summary: 'Add a certificate or education line',
    description:
      'CERTIFICATE needs a file: upload it to media-service `POST /v1/upload?purpose=vet_document` and send the `receipt`. EDUCATION lines (e.g. "MVSc" + specialities) may have no file. `isPublic` documents are shown to farmers (Certifications / Education accordions).',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 422],
    requestExample: {
      type: 'EDUCATION',
      title: 'MVSc',
      specialities: ['LAYERS', 'RESPIRATORY', 'POST_MORTEM'],
      isPublic: true,
      sortOrder: 1,
    },
    success: {
      status: 201,
      description: 'Added',
      data: DocumentViewSchema,
      example: { success: true, data: DOCUMENT },
    },
  },
  updateDocument: {
    tag,
    summary: 'Edit a document (title, specialities, public, order)',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    headers: IF_MATCH_HEADER,
    errors: [400, 404, 409, 422],
    requestExample: { isPublic: false },
    errorExamples: { 409: VERSION_CONFLICT },
    success: {
      status: 200,
      description: 'Updated',
      data: DocumentViewSchema,
      example: { success: true, data: { ...DOCUMENT, isPublic: false, version: 1 } },
    },
  },
  deactivateDocument: {
    tag,
    summary: 'Remove a document',
    description: 'The file is kept for the audit trail but no longer shown. Reason required.',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409, 422],
    requestExample: { reason: 'Replaced by the renewed certificate' },
    success: {
      status: 200,
      description: 'Removed',
      data: Joi.object({ id: Joi.string(), active: Joi.boolean() }),
      example: { success: true, data: { id: DOCUMENT.id, active: false } },
    },
  },
  me: {
    tag: dtag,
    summary: 'My vet profile',
    description: '`online` = heartbeat within 90 s (null when presence is unknown).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404],
    success: {
      status: 200,
      description: 'Profile',
      data: VetAdminViewSchema.keys({ online: Joi.boolean().allow(null) }),
      example: { success: true, data: { ...VET_EXAMPLE, online: true } },
    },
  },
  updateMe: {
    tag: dtag,
    summary: 'Edit my profile (presentation only)',
    description:
      'Photo, about, languages and clinic. Registration, fee, specialities and status are managed by admins. If-Match = the `version` you read.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    headers: IF_MATCH_HEADER,
    errors: [400, 404, 409, 422],
    requestExample: { about: 'Layer health, respiratory disease and post-mortem diagnostics.' },
    errorExamples: { 409: VERSION_CONFLICT },
    success: {
      status: 200,
      description: 'Updated',
      data: VetAdminViewSchema,
      example: { success: true, data: VET_EXAMPLE },
    },
  },
  presence: {
    tag: dtag,
    summary: 'Go online / offline',
    description:
      'Online = counted in "N vets online" (home) and offered for instant consults. Only an ACTIVE vet can go online (409 `VET_NOT_ACTIVE`). Send heartbeats every 30–60 s while online.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409, 422, 503],
    requestExample: { online: true },
    success: {
      status: 200,
      description: 'Presence',
      data: Joi.object({
        vetId: Joi.string(),
        online: Joi.boolean(),
        expiresInSeconds: Joi.number(),
      }),
      example: {
        success: true,
        data: { vetId: VET_EXAMPLE.id, online: true, expiresInSeconds: 90 },
      },
    },
  },
  heartbeat: {
    tag: dtag,
    summary: 'Presence heartbeat',
    description: 'Keeps the vet online for 90 s. 12 per minute per user.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    rateLimit: '12 per user per minute',
    errors: [404, 409, 503],
    success: {
      status: 200,
      description: 'Online',
      data: Joi.object({
        vetId: Joi.string(),
        online: Joi.boolean(),
        expiresInSeconds: Joi.number(),
      }),
      example: {
        success: true,
        data: { vetId: VET_EXAMPLE.id, online: true, expiresInSeconds: 90 },
      },
    },
  },
  verifyRenewal: {
    tag,
    summary: "Verify the vet's registration renewal",
    description:
      'The renewal the vet sent (`POST /v1/vet/doctor/me/registration-renewal`) becomes the registration, verified by you (maker ≠ checker: not the vet themself). Expiry reminders restart for the new date. A BLOCKED vet is reactivated with the status route.',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409],
    errorExamples: {
      409: {
        message: 'There is no registration renewal to verify',
        details: { reason: 'NO_RENEWAL' },
      },
    },
    success: {
      status: 200,
      description: 'Renewed',
      data: VetAdminViewSchema,
      example: { success: true, data: VET_EXAMPLE },
    },
  },
  rejectRenewal: {
    tag,
    summary: "Turn down the vet's registration renewal",
    description:
      "Wrong file or date: the request is cleared (the file stays in the vet's documents) and the vet sends a new one. Reason audited.",
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409, 422],
    success: {
      status: 200,
      description: 'Cleared',
      data: VetAdminViewSchema,
      example: { success: true, data: VET_EXAMPLE },
    },
  },
  appAccess: {
    tag,
    summary: "Pause or resume the vet's app access",
    description:
      'SUSPEND (lost phone, misuse): every doctor route of the linked account answers 403 `APP_ACCESS_SUSPENDED`, the vet goes offline and farmers cannot see or book them. RESTORE lifts it. To move the profile to a new number, send an invite instead. Reason audited.',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409, 422],
    errorExamples: {
      409: { message: 'App access is already paused', details: { reason: 'ALREADY_SUSPENDED' } },
    },
    success: {
      status: 200,
      description: 'Changed',
      data: VetAdminViewSchema,
      example: {
        success: true,
        data: {
          ...VET_EXAMPLE,
          appAccess: { suspended: true, suspendedAt: '2026-12-21T09:00:00.000Z' },
        },
      },
    },
  },
  myDocuments: {
    tag: dtag,
    summary: 'My documents',
    description:
      'Used by: FarmX Vet app → Profile → Documents. Every document of my profile (5-minute signed URLs); `isPublic` = shown to farmers.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [403, 404],
    success: {
      status: 200,
      description: 'Documents',
      data: Joi.array().items(DocumentViewSchema),
      example: { success: true, data: [DOCUMENT] },
    },
  },
  addMyDocument: {
    tag: dtag,
    summary: 'Add a certificate or degree',
    description:
      'Used by: FarmX Vet app → Profile → Documents. Upload the file first (media-service, purpose `vet_document`) and send its receipt. Private until staff make it public.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [403, 404, 422],
    success: {
      status: 201,
      description: 'Added',
      data: DocumentViewSchema,
      example: { success: true, data: { ...DOCUMENT, isPublic: false } },
    },
  },
  requestRenewal: {
    tag: dtag,
    summary: 'Send my renewed registration',
    description:
      'Used by: FarmX Vet app → Profile → Registration. The new valid-till date (later than today and the current one) and the renewed certificate (media receipt, purpose `vet_document`). Staff verify it; until then the current registration stands. A newer request replaces an older one.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [403, 404, 422],
    success: {
      status: 200,
      description: 'Sent',
      data: VetAdminViewSchema,
      example: {
        success: true,
        data: {
          ...VET_EXAMPLE,
          renewal: {
            validTill: '2031-03-31',
            documentId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9299',
            requestedAt: '2026-12-21T09:00:00.000Z',
          },
        },
      },
    },
  },
} satisfies Record<string, RouteDocs>;
