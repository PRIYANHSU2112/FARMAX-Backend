import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  AUTH_FARMER,
  AUTH_STAFF,
  AUTH_STAFF_GLOBAL,
  AUTH_VET_USER,
  adminTag,
  doctorTag,
  farmerTag,
} from '../../docs/shared.js';

export const APPLICATIONS_AREA = 'Vet applications';
export const ONBOARDING_AREA = 'Onboarding';
const tag = adminTag(APPLICATIONS_AREA);
const itag = adminTag('Vet invites');
const ftag = farmerTag(APPLICATIONS_AREA);
const vtag = doctorTag(ONBOARDING_AREA);

const S = Joi.string();
const N = S.allow(null);
const STATUSES = [
  'DRAFT',
  'SUBMITTED',
  'UNDER_REVIEW',
  'NEEDS_CHANGES',
  'APPROVED',
  'REJECTED',
  'WITHDRAWN',
];

const DocumentSchema = Joi.object({
  id: N.description('Use it to remove the file (null on D-63 farmer-app rows)'),
  type: S.valid('CERTIFICATE', 'EDUCATION'),
  title: S,
  mime: S,
  size: Joi.number().integer(),
  url: N.description('5-minute signed URL (detail reads only)'),
});

const fields = {
  id: S.required(),
  source: S.valid('FARMER_APP', 'VET_APP').required(),
  status: S.valid(...STATUSES).required(),
  statusAt: S.isoDate().required().description('When the current status began'),
  version: Joi.number().integer().required().description('If-Match for the next PUT'),
  name: S.required(),
  email: N.required(),
  degrees: Joi.array().items(S).required(),
  title: N.required(),
  about: N.required(),
  specialities: Joi.array().items(S).required(),
  languages: Joi.array().items(S).required(),
  territoryCodes: Joi.array().items(S).required(),
  serviceAreaNote: N.required(),
  photoUrl: N.required(),
  modes: Joi.array().items(S).required(),
  practiceSince: Joi.number().allow(null).required(),
  clinic: Joi.object({ name: N, address: N }).required(),
  registration: Joi.object({ no: N, council: N, validTill: N }).required(),
  documents: Joi.array().items(DocumentSchema).required(),
  currentStep: Joi.number().integer().allow(null).required(),
  declarations: Joi.object({ version: N, acceptedAt: N }).required(),
  submittedAt: N.required(),
  changesNote: N.required(),
  changesRequestedAt: N.required(),
  withdrawnAt: N.required(),
  decidedAt: N.required(),
  rejectReason: N.required(),
  vetId: N.required(),
  createdAt: S.isoDate().required(),
  updatedAt: S.isoDate().required(),
};

export const ApplicationViewSchema = Joi.object({
  ...fields,
  phone: S.required().description('Masked: last 4 digits'),
  review: Joi.object({ reviewerId: N, claimedAt: N }).required(),
  decidedBy: N.required(),
}).meta({ className: 'VetApplication' });

const ApplicantViewSchema = Joi.object({
  ...fields,
  phone: S.required().description('Your verified phone'),
  reason: N.required().description('NEEDS_CHANGES: what to change · REJECTED: why'),
  reapplyAfter: N.required().description('REJECTED: when a new application may start'),
}).meta({ className: 'VetOwnApplication' });

const InviteViewSchema = Joi.object({
  id: S.required(),
  vetId: S.required(),
  phone: S.required().description('Masked: last 4 digits'),
  status: S.valid('PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED').required(),
  expiresAt: S.isoDate().required(),
  sentCount: Joi.number().integer().required(),
  lastSentAt: S.isoDate().required(),
  createdBy: S.required(),
  acceptedBy: N.required(),
  acceptedAt: N.required(),
  revokedBy: N.required(),
  revokedAt: N.required(),
  version: Joi.number().integer().required(),
  createdAt: S.isoDate().required(),
}).meta({ className: 'VetInvite' });

const BASE = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9401',
  source: 'VET_APP',
  status: 'SUBMITTED',
  statusAt: '2026-12-21T06:00:00.000Z',
  version: 4,
  name: 'Dr. Lavanya',
  email: 'lavanya@example.com',
  degrees: ['BVSc'],
  title: 'Poultry Vet',
  about: 'Broiler health and biosecurity.',
  specialities: ['BROILER_HEALTH', 'BIOSECURITY'],
  languages: ['EN', 'HI'],
  territoryCodes: [],
  serviceAreaNote: 'Eluru, Bhimavaram and nearby villages',
  photoUrl: null,
  modes: ['VOICE', 'CHAT', 'VIDEO'],
  practiceSince: 2019,
  clinic: { name: null, address: null },
  registration: { no: '5120', council: 'APSVC', validTill: '2029-06-30' },
  documents: [
    {
      id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9411',
      type: 'CERTIFICATE',
      title: 'APSVC registration',
      mime: 'application/pdf',
      size: 182_400,
      url: null,
    },
  ],
  currentStep: 5,
  declarations: { version: '2026-12', acceptedAt: '2026-12-21T06:00:00.000Z' },
  submittedAt: '2026-12-21T06:00:00.000Z',
  changesNote: null,
  changesRequestedAt: null,
  withdrawnAt: null,
  decidedAt: null,
  rejectReason: null,
  vetId: null,
  createdAt: '2026-12-20T15:00:00.000Z',
  updatedAt: '2026-12-21T06:00:00.000Z',
};
const APPLICATION = {
  ...BASE,
  phone: '******4321',
  review: { reviewerId: null, claimedAt: null },
  decidedBy: null,
};
const OWN = { ...BASE, phone: '+919876504321', reason: null, reapplyAfter: null };
const INVITE = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9501',
  vetId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9201',
  phone: '******1234',
  status: 'PENDING',
  expiresAt: '2026-12-28T06:00:00.000Z',
  sentCount: 1,
  lastSentAt: '2026-12-21T06:00:00.000Z',
  createdBy: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9204',
  acceptedBy: null,
  acceptedAt: null,
  revokedBy: null,
  revokedAt: null,
  version: 0,
  createdAt: '2026-12-21T06:00:00.000Z',
};

const own = (description: string, example: object = OWN) => ({
  status: 200 as const,
  description,
  data: ApplicantViewSchema,
  example: { success: true, data: example },
});
const staff = (description: string, example: object = APPLICATION) => ({
  status: 200 as const,
  description,
  data: ApplicationViewSchema,
  example: { success: true, data: example },
});
const invite = (description: string, example: object = INVITE, status: 200 | 201 = 200) => ({
  status,
  description,
  data: InviteViewSchema,
  example: { success: true, data: example },
});

export const applicationsDocs = {
  // ── farmer app (D-63; applying moved to the FarmX Vet app) ──
  apply: {
    tag: ftag,
    summary: 'Apply as a vet (moved to the FarmX Vet app)',
    description:
      'Retired by D-81: always **410** with `details.reason = MOVED_TO_VET_APP`. Vets sign in to the FarmX Vet app and apply there (`/v1/vet/onboarding/*`). Applications already sent from the farmer app are still decided by staff.',
    auth: AUTH_FARMER,
    errors: [410],
    success: { status: 204, description: 'Never returned: the route always answers 410.' },
  },
  mine: {
    tag: ftag,
    summary: 'My vet applications (sent from the farmer app)',
    description: 'Newest first, at most 20. Phone masked.',
    auth: AUTH_FARMER,
    success: {
      status: 200,
      description: 'Applications',
      data: Joi.array().items(ApplicationViewSchema),
      example: { success: true, data: [{ ...APPLICATION, source: 'FARMER_APP' }] },
    },
  },

  // ── FarmX Vet app ──
  options: {
    tag: vtag,
    summary: 'Apply wizard lists and texts',
    description:
      'Used by: FarmX Vet app → Apply. Active speciality / language options, consult modes, document types, the declarations to accept (English + Hindi; send `declarations.version` with the submit), limits and the re-apply wait after a rejection.',
    auth: AUTH_VET_USER,
    success: {
      status: 200,
      description: 'Options',
      data: Joi.object({
        specialities: Joi.array().items(Joi.object({ code: S, label: S })),
        languages: Joi.array().items(Joi.object({ code: S, label: S })),
        modes: Joi.array().items(S),
        documentTypes: Joi.array().items(S),
        declarations: Joi.object({
          version: S,
          items: Joi.array().items(Joi.object({ en: S, hi: S })),
        }),
        limits: Joi.object({
          documents: Joi.number(),
          degrees: Joi.number(),
          specialities: Joi.number(),
          languages: Joi.number(),
        }),
        reapplyWaitDays: Joi.number().integer(),
      }),
      example: {
        success: true,
        data: {
          specialities: [{ code: 'BROILER_HEALTH', label: 'Broiler Health' }],
          languages: [
            { code: 'EN', label: 'English' },
            { code: 'HI', label: 'Hindi' },
          ],
          modes: ['VOICE', 'CHAT', 'VIDEO'],
          documentTypes: ['CERTIFICATE', 'EDUCATION'],
          declarations: {
            version: '2026-12',
            items: [
              {
                en: 'The details and documents I have given are true, complete and my own.',
                hi: 'मेरे द्वारा दी गई जानकारी और दस्तावेज़ सही, पूर्ण और मेरे अपने हैं।',
              },
            ],
          },
          limits: { documents: 10, degrees: 8, specialities: 12, languages: 10 },
          reapplyWaitDays: 30,
        },
      },
    },
  },
  current: {
    tag: vtag,
    summary: 'My application',
    description:
      "Used by: FarmX Vet app → ApplicationStatus / Apply (resume). My newest application in any status (`data: null` = never applied), with 5-minute signed document URLs. `status` + `statusAt` + `reason` are the app's ApplicationState. When a vet profile is already linked, open the app's main screens instead (`GET /v1/vet/doctor/me`).",
    auth: AUTH_VET_USER,
    success: {
      status: 200,
      description: 'Application or null',
      data: ApplicantViewSchema.allow(null),
      example: { success: true, data: OWN },
    },
  },
  saveDraft: {
    tag: vtag,
    summary: 'Save the Apply wizard (draft)',
    description:
      'Used by: FarmX Vet app → Apply (every step). Send the fields that changed (null clears; arrays replace; `currentStep` resumes the wizard). With an open DRAFT / NEEDS_CHANGES application send **If-Match** = its `version` (409 `VERSION_CONFLICT` with `currentVersion` when stale; 409 `NOT_EDITABLE` while staff review it). Without one a new DRAFT starts (If-Match absent or 0; `name` required): 409 `REAPPLY_WAIT` (`reapplyAfter`) within the wait after a rejection, 409 `ALREADY_APPROVED` after an approval. Codes must be active options.',
    auth: AUTH_VET_USER,
    headers: {
      'If-Match': {
        description:
          'The `version` you read. Required when editing an open application; absent or "0" starts a new one.',
        required: false,
      },
    },
    errors: [400, 409, 422],
    errorExamples: {
      409: {
        message: 'You can apply again from 2027-01-20',
        details: { reason: 'REAPPLY_WAIT', reapplyAfter: '2027-01-20T06:00:00.000Z' },
      },
    },
    success: own('Saved draft', { ...OWN, status: 'DRAFT', submittedAt: null, version: 3 }),
  },
  addDocument: {
    tag: vtag,
    summary: 'Attach a certificate / degree',
    description:
      'Used by: FarmX Vet app → Apply → Documents. Upload first (media-service, purpose `vet_document`), then send the receipt. Only while DRAFT / NEEDS_CHANGES (409 `NOT_EDITABLE`); at most 10 files. The form `version` does not change.',
    auth: AUTH_VET_USER,
    errors: [404, 409, 422],
    success: {
      status: 201,
      description: 'Attached',
      data: DocumentSchema,
      example: { success: true, data: BASE.documents[0] },
    },
  },
  removeDocument: {
    tag: vtag,
    summary: 'Remove an attached file',
    description: 'Used by: FarmX Vet app → Apply → Documents. Only while DRAFT / NEEDS_CHANGES.',
    auth: AUTH_VET_USER,
    errors: [404, 409],
    success: {
      status: 200,
      description: 'Removed',
      data: Joi.object({ documentId: S, removed: Joi.boolean() }),
      example: {
        success: true,
        data: { documentId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9411', removed: true },
      },
    },
  },
  submit: {
    tag: vtag,
    summary: 'Submit my application',
    description:
      'Used by: FarmX Vet app → Apply → Declarations → Submit. DRAFT / NEEDS_CHANGES → SUBMITTED with the declarations accepted (`declarationsVersion` must be the current one: 409 `DECLARATIONS_OUTDATED` with `currentVersion`). Missing fields answer 422 with every issue (degrees, specialities, languages, modes, registration, a CERTIFICATE file). Safe to repeat: a submitted application answers 200 again. Staff are alerted (`vet.application_submitted.v1`). 5 per hour.',
    auth: AUTH_VET_USER,
    errors: [404, 409, 422, 429],
    success: own('Submitted'),
  },
  withdraw: {
    tag: vtag,
    summary: 'Withdraw my application',
    description:
      'Used by: FarmX Vet app → ApplicationStatus. Any open application (DRAFT … NEEDS_CHANGES) → WITHDRAWN; a new one may start at once. Safe to repeat.',
    auth: AUTH_VET_USER,
    errors: [404, 409],
    success: own('Withdrawn', {
      ...OWN,
      status: 'WITHDRAWN',
      withdrawnAt: '2026-12-22T06:00:00.000Z',
    }),
  },
  myInvite: {
    tag: vtag,
    summary: 'An invite for my number',
    description:
      'Used by: FarmX Vet app → after sign-in. Staff linked a vet profile to my phone (a new number, a profile staff made, an approved farmer-app application): accept it to work as that vet. `data: null` = none.',
    auth: AUTH_VET_USER,
    success: {
      status: 200,
      description: 'Invite or null',
      data: Joi.object({
        id: S,
        vet: Joi.object({ id: S, name: S, photoUrl: N }).allow(null),
        expiresAt: S.isoDate(),
      }).allow(null),
      example: {
        success: true,
        data: {
          id: INVITE.id,
          vet: { id: INVITE.vetId, name: 'Dr. K. Srinivas', photoUrl: null },
          expiresAt: INVITE.expiresAt,
        },
      },
    },
  },
  acceptInvite: {
    tag: vtag,
    summary: 'Accept an invite',
    description:
      'Used by: FarmX Vet app → Invite. Only the account signed in with the invited phone (anything else answers 404). The vet profile is linked to my account (moved from an old number if it had one); then open `GET /v1/vet/doctor/me`. 409 `INVITE_USED` when it was accepted / revoked meanwhile, `USER_ALREADY_VET` when my account already works as another vet.',
    auth: AUTH_VET_USER,
    errors: [404, 409],
    success: {
      status: 200,
      description: 'Linked',
      data: Joi.object({ vetId: S }),
      example: { success: true, data: { vetId: INVITE.vetId } },
    },
  },

  // ── admin ──
  list: {
    tag,
    summary: 'Vet applications',
    description:
      'Newest first. Filters: `status` (drafts are never listed), `source` (VET_APP = FarmX Vet app, FARMER_APP = D-63 route). Phone masked.',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.view',
    success: {
      status: 200,
      description: 'Page',
      data: Joi.array().items(ApplicationViewSchema),
      example: {
        success: true,
        data: [APPLICATION],
        meta: { nextCursor: null, limit: 20 },
      },
    },
  },
  get: {
    tag,
    summary: 'One application (with signed file URLs)',
    description: 'A draft answers 404 (not submitted yet).',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.view',
    errors: [404],
    success: staff('Application'),
  },
  claim: {
    tag,
    summary: 'Claim for review',
    description:
      'SUBMITTED → UNDER_REVIEW with you as reviewer; on an application another reviewer claimed, you take it over (audited). Never your own application (409 `MAKER_CHECKER`). Any reviewer may still decide.',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.manage',
    errors: [404, 409],
    success: staff('Claimed', {
      ...APPLICATION,
      status: 'UNDER_REVIEW',
      review: {
        reviewerId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9204',
        claimedAt: '2026-12-21T07:00:00.000Z',
      },
    }),
  },
  requestChanges: {
    tag,
    summary: 'Ask the applicant for changes',
    description:
      'SUBMITTED / UNDER_REVIEW → NEEDS_CHANGES with a note the applicant sees in the app (push `vet.application_decided.v1`); they edit and resubmit. FarmX Vet app applications only (409 `NOT_EDITABLE_SOURCE` for farmer-app ones).',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.manage',
    errors: [404, 409, 422],
    success: staff('Sent back', {
      ...APPLICATION,
      status: 'NEEDS_CHANGES',
      changesNote: 'Upload the full certificate (both pages).',
      changesRequestedAt: '2026-12-21T08:00:00.000Z',
    }),
  },
  approve: {
    tag,
    summary: 'Approve: create the vet profile',
    description:
      "SUBMITTED / UNDER_REVIEW → APPROVED and the vet profile (registration verified by you) in one transaction. Maker ≠ checker: never your own application or account. A **VET_APP** application links the applicant's own FarmX Vet app account (send neither `userId` nor `invitePhone`; 409 `APPLICANT_UNAVAILABLE` if that account is not active). A **FARMER_APP** application needs either `userId` (a staff account, web doctor panel) or `invitePhone`: the vet-app number to invite (409 `PHONE_IN_USE` when it belongs to a farmer or staff account, e.g. the applicant's own farmer number). `territoryCodes` come from the applicant's service-area note. FARMX vets need `nodeId` and `vets.manage` at that warehouse.",
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.manage',
    errors: [403, 404, 409, 422],
    errorExamples: {
      409: {
        message: 'You cannot approve your own application or link your own account',
        details: { reason: 'MAKER_CHECKER' },
      },
    },
    success: {
      status: 200,
      description: 'Approved',
      data: ApplicationViewSchema.keys({ vetId: S }),
      example: {
        success: true,
        data: {
          ...APPLICATION,
          status: 'APPROVED',
          decidedAt: '2026-12-21T09:00:00.000Z',
          vetId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9201',
        },
      },
    },
  },
  reject: {
    tag,
    summary: 'Reject an application',
    description:
      'SUBMITTED / UNDER_REVIEW / NEEDS_CHANGES → REJECTED with a reason the applicant sees. They may apply again after `reapplyWaitDays` (setting, 30).',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.manage',
    errors: [404, 409, 422],
    success: staff('Rejected', {
      ...APPLICATION,
      status: 'REJECTED',
      decidedAt: '2026-12-21T09:00:00.000Z',
      rejectReason: 'Registration number does not match the council register.',
    }),
  },

  // ── invites ──
  listInvites: {
    tag: itag,
    summary: 'Vet app invites',
    description:
      'Newest first. Filters: `vetId`, `status`. A PENDING invite past its expiry reads EXPIRED. Phone masked.',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.view',
    success: {
      status: 200,
      description: 'Page',
      data: Joi.array().items(InviteViewSchema),
      example: { success: true, data: [INVITE], meta: { nextCursor: null, limit: 20 } },
    },
  },
  invite: {
    tag: itag,
    summary: 'Invite a vet profile to a FarmX Vet app number',
    description:
      "The vet signs in to the FarmX Vet app with this number and accepts (`/v1/vet/onboarding/invites/{id}/accept`); the profile is then linked to that account, moved from an old number if it had one. 409 `PHONE_IN_USE` (a farmer / staff account's number), `PHONE_INVITED` / `INVITE_PENDING` (a live invite exists: resend or revoke it), `ALREADY_LINKED`, `VET_INACTIVE`. Expires after `inviteTtlDays` (7). The SMS is sent from D-81 P2.",
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [403, 404, 409, 422],
    success: invite('Invited', INVITE, 201),
  },
  resendInvite: {
    tag: itag,
    summary: 'Send an invite again',
    description:
      'A fresh expiry; at most `inviteMaxSends` (5) sends per invite (409 `INVITE_SEND_LIMIT`).',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [403, 404, 409],
    success: invite('Sent again', { ...INVITE, sentCount: 2 }),
  },
  revokeInvite: {
    tag: itag,
    summary: 'Revoke an invite',
    description: 'PENDING → REVOKED (reason audited).',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [403, 404, 409, 422],
    success: invite('Revoked', {
      ...INVITE,
      status: 'REVOKED',
      revokedBy: INVITE.createdBy,
      revokedAt: '2026-12-22T06:00:00.000Z',
    }),
  },
} satisfies Record<string, RouteDocs>;
